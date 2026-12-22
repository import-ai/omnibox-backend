import { isDeepStrictEqual } from 'node:util';

import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { I18nService } from 'nestjs-i18n';
import { ConversationAttachment } from 'omniboxd/attachments/entities/conversation-attachment.entity';
import { MessageAttachment } from 'omniboxd/attachments/entities/message-attachment.entity';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { branchRelations } from 'omniboxd/conversations/conversation-branch';
import { Conversation } from 'omniboxd/conversations/entities/conversation.entity';
import { agentTokenDeltaOf } from 'omniboxd/messages/agent-token-usage';
import { AnswerTiming, endAnswerTiming } from 'omniboxd/messages/answer-timing';
import { CreateMessageDto } from 'omniboxd/messages/dto/create-message.dto';
import {
  isMessageIndexable,
  Message,
  MessageAttrs,
  MessageStatus,
  OpenAIMessage,
  OpenAIMessageRole,
} from 'omniboxd/messages/entities/message.entity';
import { queryTime } from 'omniboxd/messages/query-time';
import { NamespacesService } from 'omniboxd/namespaces/namespaces.service';
import { Task } from 'omniboxd/tasks/tasks.entity';
import { WizardTaskService } from 'omniboxd/tasks/wizard-task.service';
import { User } from 'omniboxd/user/entities/user.entity';
import { Transaction, transaction } from 'omniboxd/utils/transaction-utils';
import {
  DataSource,
  EntityManager,
  In,
  IsNull,
  MoreThan,
  Not,
  Repository,
} from 'typeorm';

import {
  ChatCheckpointResponse,
  ChatDeltaResponse,
} from '../wizard/dto/chat-response.dto';

const TASK_PRIORITY = 5;

@Injectable()
export class MessagesService {
  constructor(
    @InjectRepository(Message)
    private readonly messageRepository: Repository<Message>,
    @InjectRepository(Conversation)
    private readonly conversationRepository: Repository<Conversation>,
    private readonly dataSource: DataSource,
    private readonly wizardTaskService: WizardTaskService,
    private readonly namespacesService: NamespacesService,
    private readonly i18n: I18nService,
  ) {}

  async create(
    namespaceId: string,
    conversationId: string,
    userId: string | null,
    dto: CreateMessageDto,
    index: boolean = true,
    queryOptions?: { timeZone?: string; clientRequestId?: string },
  ): Promise<Message & { reused?: boolean }> {
    if (userId) {
      await this.namespacesService.getMe(namespaceId, userId);
      const ownsConversation = await this.conversationRepository.existsBy({
        id: conversationId,
        namespaceId,
        userId,
      });
      if (!ownsConversation) {
        throw new AppException(
          this.i18n.t('conversation.errors.accessDenied'),
          'CONVERSATION_ACCESS_DENIED',
          HttpStatus.FORBIDDEN,
        );
      }
    }
    const message = this.messageRepository.create({
      message: dto.message,
      conversationId,
      userId,
      parentId: dto.parentId,
      attrs: dto.attrs,
      status: dto.status,
    });
    return await transaction(this.dataSource.manager, async (tx) => {
      const manager = tx.entityManager;
      if (dto.attrs?.turn_id) {
        const turn = await manager.getRepository(Message).findOneOrFail({
          where: {
            id: dto.attrs.turn_id,
            conversationId,
            userId: userId ?? IsNull(),
          },
          lock: { mode: 'pessimistic_write' },
        });
        if (
          dto.attrs.turn_run_id &&
          turn.attrs?.stopped_runs?.includes(dto.attrs.turn_run_id)
        ) {
          throw new AppException(
            this.i18n.t('system.errors.wizardRequestFailed'),
            'STREAM_CANCELED',
            HttpStatus.CONFLICT,
          );
        }
      }
      if (queryOptions?.clientRequestId) {
        await manager.getRepository(Conversation).findOneOrFail({
          where: { id: conversationId, namespaceId },
          lock: { mode: 'pessimistic_write' },
        });
        // ponytail: scan one conversation's messages; index the JSON key if histories grow large.
        const existing = await manager
          .getRepository(Message)
          .createQueryBuilder('message')
          .where('message.conversationId = :conversationId', { conversationId })
          .andWhere(
            "message.attrs ->> 'client_request_id' = :clientRequestId",
            queryOptions,
          )
          .getOne();
        if (existing) {
          if (
            existing.userId !== userId ||
            existing.parentId !== (dto.parentId || null) ||
            !isDeepStrictEqual(existing.message, dto.message) ||
            !isDeepStrictEqual(
              existing.attrs?.tool_call,
              dto.attrs?.tool_call,
            ) ||
            !isDeepStrictEqual(existing.attrs?.composer, dto.attrs?.composer)
          ) {
            throw new AppException(
              this.i18n.t('system.errors.wizardRequestFailed'),
              'QUERY_REQUEST_CONFLICT',
              HttpStatus.CONFLICT,
            );
          }
          return Object.assign(existing, { reused: true });
        }
        message.attrs = {
          ...message.attrs,
          client_request_id: queryOptions.clientRequestId,
        };
      }
      const savedMsg = await manager.save(message);
      if (queryOptions && !dto.attrs?.tool_call?.decisions?.length) {
        savedMsg.attrs = {
          ...savedMsg.attrs,
          user_context: {
            ...savedMsg.attrs?.user_context,
            created_at: queryTime(savedMsg.createdAt, queryOptions.timeZone),
          },
        };
        await manager.save(savedMsg);
      }
      const images =
        (dto.attrs as any)?.composer?.display_parts?.filter(
          (part: any) => part.type === 'image' && part.attachment_id,
        ) ?? [];
      if (images.length > 0) {
        const attachmentIds = images.map((part: any) => part.attachment_id);
        const ownership = {
          id: In(attachmentIds),
          namespaceId,
          conversationId,
          userId: userId ?? '',
        };
        const attachments = await manager
          .getRepository(ConversationAttachment)
          .find({
            where: [
              { ...ownership, consumedAt: Not(IsNull()) },
              {
                ...ownership,
                consumedAt: IsNull(),
                expiresAt: MoreThan(new Date()),
              },
            ],
            order: { id: 'ASC' },
            lock: { mode: 'pessimistic_write' },
          });
        if (attachments.length !== new Set(attachmentIds).size) {
          throw new AppException(
            this.i18n.t('attachment.errors.conversationAttachmentUnavailable'),
            'CONVERSATION_ATTACHMENT_ACCESS_DENIED',
            HttpStatus.FORBIDDEN,
          );
        }
        await manager.save(
          images.map((part: any, position: number) =>
            manager.getRepository(MessageAttachment).create({
              messageId: savedMsg.id,
              attachmentId: part.attachment_id,
              position,
            }),
          ),
        );
        const consumedAt = new Date();
        for (const attachment of attachments) {
          attachment.consumedAt ??= consumedAt;
        }
        await manager.save(attachments);
      }
      if (index && userId) {
        await this.wizardTaskService.emitUpsertMessageIndexTask(
          TASK_PRIORITY,
          userId,
          namespaceId,
          conversationId,
          savedMsg,
          tx,
        );
      }
      return savedMsg;
    });
  }

  async update(
    id: string,
    namespaceId: string,
    conversationId: string,
    dto: Partial<CreateMessageDto>,
    index: boolean = true,
  ): Promise<Message> {
    return await transaction(this.dataSource.manager, async (tx) => {
      const manager = tx.entityManager;
      const message = await this.lockStreamMessage(manager, id);
      if (
        message.status === MessageStatus.STOPPED &&
        dto.status !== MessageStatus.STOPPED
      )
        return message;
      const stoppedRuns = message.attrs?.stopped_runs;
      Object.assign(message, dto);
      if (stoppedRuns?.length)
        message.attrs = {
          ...message.attrs,
          stopped_runs: [
            ...new Set([
              ...stoppedRuns,
              ...(message.attrs?.stopped_runs ?? []),
            ]),
          ],
        };
      const updatedMsg = await manager.save(message);
      if (index && message.userId) {
        await this.wizardTaskService.emitUpsertMessageIndexTask(
          TASK_PRIORITY,
          message.userId,
          namespaceId,
          conversationId,
          message,
          tx,
        );
      }
      return updatedMsg;
    });
  }

  async isIndexable(message: Message, tx?: Transaction): Promise<boolean> {
    const repo =
      tx?.entityManager.getRepository(Message) || this.messageRepository;
    const children =
      message.message.role === OpenAIMessageRole.ASSISTANT
        ? await repo.findBy({
            parentId: message.id,
            conversationId: message.conversationId,
          })
        : [];
    return isMessageIndexable(message, children);
  }

  /**
   * Provides the conversation data needed to update the user's personal memory:
   * the user's query, the final assistant answer, and when each was created.
   *
   * Called before queuing an automatic memory task, and again whenever that task
   * runs or retries, so it checks the latest messages without loading the whole chat.
   *
   * Reports whether this round already attempted to edit memory. Callers skip
   * automatic memory updates in that case, whether the user accepted or rejected
   * the edit, to avoid repeating or overriding that interaction.
   *
   * Returns null if the answer is not eligible as a final answer or its user query
   * cannot be found. Only reads data; does not mark the round complete, queue tasks,
   * or write memory.
   */
  async completedTurn(message: Message, tx?: Transaction) {
    if (
      message.message.role !== OpenAIMessageRole.ASSISTANT ||
      !(await this.isIndexable(message, tx))
    )
      return null;
    const repo =
      tx?.entityManager.getRepository(Message) || this.messageRepository;
    let current: Message | null = message;
    let memoryWriteAttempt = false;
    const visited = new Set<string>();
    while (current) {
      if (
        visited.has(current.id) ||
        current.conversationId !== message.conversationId ||
        current.userId !== message.userId
      )
        return null;
      visited.add(current.id);
      if (
        current.message.role === OpenAIMessageRole.USER &&
        !current.attrs?.tool_call?.decisions?.length
      ) {
        const serialize = (row: Message) => ({
          id: row.id,
          content: row.message.content || '',
          created_at: row.createdAt,
        });
        return {
          query: serialize(current),
          assistant: serialize(message),
          memory_write_attempt: memoryWriteAttempt,
        };
      }
      memoryWriteAttempt ||= !!current.attrs?.context?.memory_write_attempt;
      if (!current.parentId) return null;
      current = await repo.findOneBy({
        id: current.parentId,
        conversationId: message.conversationId,
      });
    }
    return null;
  }

  async indexFinalAssistant(
    id: string,
    namespaceId: string,
    conversationId: string,
    onCompleted?: (tx: Transaction) => Promise<void>,
  ): Promise<void> {
    await transaction(this.dataSource.manager, async (tx) => {
      const repo = tx.entityManager.getRepository(Message);
      const message = await repo.findOneOrFail({
        where: { id, conversationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (
        message.message.role !== OpenAIMessageRole.ASSISTANT ||
        !(await this.isIndexable(message, tx))
      )
        return;
      const taskRepo = tx.entityManager.getRepository(Task);
      const alreadyEnqueued = await taskRepo
        .createQueryBuilder('task')
        .withDeleted()
        // Matches idx_tasks_message_index_dedup; the function stays a literal
        // so the planner can use the partial index.
        .where("task.function = 'upsert_message_index'")
        .andWhere('task.namespaceId = :namespaceId', { namespaceId })
        .andWhere("task.input ->> 'conversation_id' = :conversationId", {
          conversationId,
        })
        .andWhere("task.input ->> 'message_id' = :id", { id })
        .getExists();
      if (!alreadyEnqueued) {
        await this.wizardTaskService.emitUpsertMessageIndexTask(
          TASK_PRIORITY,
          message.userId!,
          namespaceId,
          conversationId,
          message,
          tx,
        );
      }
      await onCompleted?.(tx);
    });
  }

  add(source?: string, delta?: string): string | undefined {
    return delta ? (source || '') + delta : source;
  }

  async saveCheckpoint(id: string, chunk: ChatCheckpointResponse) {
    if (!chunk.checkpoint) return;
    return this.dataSource.transaction(async (manager) => {
      const message = await this.lockStreamMessage(manager, id);
      if (message.status === MessageStatus.STOPPED) return message;
      message.attrs = {
        ...message.attrs,
        context: { ...message.attrs?.context, checkpoint: chunk.checkpoint },
      };
      message.status = MessageStatus.SUCCESS;
      return manager.save(message);
    });
  }

  async setAnswerTiming(
    id: string,
    timing: AnswerTiming,
  ): Promise<Message | null> {
    return this.writeAnswerTiming(id, timing, { requireRowStatus: true });
  }

  /**
   * Terminal timing for a steered turn whose assistant row was already closed
   * (its eos set SUCCESS before the run failed/stopped). The row status no
   * longer describes the turn outcome, so only identity, the stopped-run
   * guard and the running-timing precondition apply.
   */
  async finalizeAnswerTiming(
    id: string,
    timing: AnswerTiming,
  ): Promise<Message | null> {
    return this.writeAnswerTiming(id, timing, { requireRowStatus: false });
  }

  private async writeAnswerTiming(
    id: string,
    timing: AnswerTiming,
    options: { requireRowStatus: boolean },
  ): Promise<Message | null> {
    return this.dataSource.transaction(async (manager) => {
      const message = await this.lockStreamMessage(manager, id);
      if (
        message.attrs?.turn_run_id !== timing.run_id ||
        message.attrs?.answer_timing?.answer_id !== timing.answer_id
      )
        return null;
      if (
        options.requireRowStatus &&
        (timing.status === 'failed'
          ? message.status !== MessageStatus.FAILED
          : message.status !== MessageStatus.SUCCESS)
      )
        return null;
      if (message.attrs.turn_id) {
        const turn = await manager
          .getRepository(Message)
          .findOneByOrFail({ id: message.attrs.turn_id });
        if (turn.attrs?.stopped_runs?.includes(timing.run_id)) return null;
      }
      if (message.attrs.answer_timing?.status !== 'running') return message;
      message.attrs = { ...message.attrs, answer_timing: timing };
      return manager.save(message);
    });
  }

  private async lockStreamMessage(
    manager: EntityManager,
    id: string,
  ): Promise<Message> {
    const repo = manager.getRepository(Message);
    const snapshot = await repo.findOneByOrFail({ id });
    if (snapshot.attrs?.turn_id && snapshot.attrs.turn_id !== id) {
      await repo.findOneOrFail({
        where: { id: snapshot.attrs.turn_id },
        lock: { mode: 'pessimistic_write' },
      });
    }
    return repo.findOneOrFail({
      where: { id },
      lock: { mode: 'pessimistic_write' },
    });
  }

  async settleInterruptedUsage(id: string, usage: MessageAttrs['usage']) {
    const tokens = agentTokenDeltaOf({ usage });
    if (!tokens) return;
    return this.dataSource.transaction(async (manager) => {
      const message = await this.lockStreamMessage(manager, id);
      if (
        message.message.role !== OpenAIMessageRole.ASSISTANT ||
        message.attrs?.usage
      )
        return;
      message.attrs = { ...message.attrs, usage };
      message.inputTokenCached += tokens.inputTokenCached;
      message.inputTokenUncached += tokens.inputTokenUncached;
      message.outputToken += tokens.outputToken;
      return manager.save(message);
    });
  }

  async updateDelta(id: string, delta: ChatDeltaResponse) {
    const deltaMessage: Partial<OpenAIMessage> = delta.message;

    return this.dataSource.transaction(async (manager) => {
      const message = await this.lockStreamMessage(manager, id);
      const finishingBackgroundTool =
        message.status === MessageStatus.SUCCESS &&
        message.message.role === OpenAIMessageRole.TOOL &&
        !!deltaMessage.tool_call_id &&
        message.message.tool_call_id === deltaMessage.tool_call_id &&
        message.attrs?.tool_call?.status === 'running' &&
        ['success', 'failed'].includes(delta.attrs?.tool_call?.status ?? '');
      if (
        !finishingBackgroundTool &&
        [
          MessageStatus.SUCCESS,
          MessageStatus.STOPPED,
          MessageStatus.FAILED,
        ].includes(message.status)
      ) {
        return message;
      }

      // >>> OpenAI Message
      message.message.content = this.add(
        message.message.content,
        deltaMessage.content,
      );
      message.message.reasoning_content = this.add(
        message.message.reasoning_content,
        deltaMessage.reasoning_content,
      );
      if (deltaMessage.tool_calls && deltaMessage.tool_calls.length > 0) {
        message.message.tool_calls = deltaMessage.tool_calls;
      }
      if (deltaMessage.tool_call_id) {
        message.message.tool_call_id = deltaMessage.tool_call_id;
      }
      // <<< OpenAI Message
      if (!finishingBackgroundTool) message.status = MessageStatus.STREAMING;
      if (delta.attrs) {
        message.attrs = message.attrs || {};
        Object.assign(message.attrs, delta.attrs);
      }
      // attrs.usage is overwritten by the merge above, so the columns are what
      // add up to the whole call. Agent credits are billed off them at eos.
      const tokens = agentTokenDeltaOf(delta.attrs);
      if (tokens) {
        message.inputTokenCached += tokens.inputTokenCached;
        message.inputTokenUncached += tokens.inputTokenUncached;
        message.outputToken += tokens.outputToken;
      }
      return await manager.save(message);
    });
  }

  async findAll(userId: string | undefined, conversationId: string) {
    return await this.messageRepository.find({
      where: { conversationId, userId: userId ? userId : IsNull() },
      order: { createdAt: 'ASC' },
    });
  }

  // The newest message no other message replies to. Messages saved in one
  // transaction share a created_at, so recency alone can pick a message that
  // already has a reply.
  async findSubmitted(
    userId: string,
    conversationId: string,
    requestId: string,
  ) {
    return this.messageRepository
      .createQueryBuilder('message')
      .where(
        'message.conversationId = :conversationId AND message.userId = :userId',
        { conversationId, userId },
      )
      .andWhere("message.attrs ->> 'client_request_id' = :requestId", {
        requestId,
      })
      .getOne();
  }

  async findLatest(userId: string, conversationId: string) {
    const messages = await this.messageRepository.find({
      select: { id: true, parentId: true, createdAt: true },
      where: { conversationId, userId },
    });
    const parentIds = new Set(messages.map((message) => message.parentId));
    const [leaf] = messages
      .filter((message) => !parentIds.has(message.id))
      .sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() ||
          b.id.localeCompare(a.id),
      );
    if (!leaf) return null;
    return await this.messageRepository.findOne({ where: { id: leaf.id } });
  }

  // Filtered by conversation so the lookup uses the conversation index.
  async findChildren(id: string, conversationId: string) {
    return await this.messageRepository.find({
      where: { parentId: id, conversationId },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
  }

  // Filtered by conversation so the lookup uses the conversation index.
  async hasChildren(id: string, conversationId: string) {
    return await this.messageRepository.exists({
      where: { parentId: id, conversationId },
    });
  }

  // The newest message below `id`, following the newest child at each step
  // (the history API's branch rule).
  async findLeafBelow(
    id: string,
    conversationId: string,
    userId: string | undefined,
  ) {
    const nodes = await this.messageRepository.find({
      select: { id: true, parentId: true, createdAt: true },
      where: { conversationId, userId: userId ? userId : IsNull() },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
    const leafId = branchRelations(
      nodes.map((node) => ({
        id: node.id,
        parent_id: node.parentId,
        role: '',
        status: MessageStatus.SUCCESS,
        has_content: false,
        has_tool_calls: false,
        is_decision: false,
      })),
    ).leaf(id);
    return await this.messageRepository.findOne({ where: { id: leafId } });
  }

  async findOneInConversation(
    id: string,
    conversationId: string,
    userId: string | undefined,
  ) {
    return await this.messageRepository.findOne({
      where: { id, conversationId, userId: userId ? userId : IsNull() },
    });
  }

  async findNullable(id: string) {
    return this.messageRepository.findOneBy({ id });
  }

  async findOne(id: string) {
    return await this.messageRepository.findOneOrFail({
      where: { id },
    });
  }

  async findOneForUser(id: string, userId: string) {
    return await this.messageRepository.findOneOrFail({
      where: { id, userId },
    });
  }

  async stopRunning(
    namespaceId: string,
    conversationId: string,
    userId: string | undefined,
    leafId?: string,
    activeRun?: { id: string; queryId: string },
  ): Promise<Message | null> {
    const stoppedAt = new Date();
    const messages = await this.findAll(userId, conversationId);
    const byId = new Map(messages.map((m) => [m.id, m]));
    const parents = new Set(messages.map((m) => m.parentId));
    let leaf = leafId
      ? byId.get(leafId)
      : messages
          .filter((m) => !parents.has(m.id))
          .sort(
            (a, b) =>
              b.createdAt.getTime() - a.createdAt.getTime() ||
              b.id.localeCompare(a.id),
          )[0];
    if (!leaf) return null;
    const queryId = activeRun?.queryId ?? leaf.attrs?.turn_id;
    const branch: Message[] = [];
    const seen = new Set<string>();
    while (leaf && !seen.has(leaf.id)) {
      seen.add(leaf.id);
      branch.push(leaf);
      if (
        leaf.message.role === OpenAIMessageRole.USER &&
        !leaf.attrs?.tool_call?.decisions?.length &&
        (!queryId || leaf.id === queryId)
      )
        break;
      leaf = leaf.parentId ? byId.get(leaf.parentId) : undefined;
    }
    const query = queryId ? byId.get(queryId) : branch.at(-1);
    if (
      !query ||
      !branch.some((m) => m.id === query.id) ||
      query.message.role !== OpenAIMessageRole.USER
    )
      return null;
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(Message);
      const turn = await repo.findOneOrFail({
        where: { id: query.id },
        lock: { mode: 'pessimistic_write' },
      });
      const scoped = await repo.find({
        where: { conversationId, userId: userId ?? IsNull() },
      });
      const activeIds = new Set(branch.map((m) => m.id));
      const runId = activeRun?.id ?? branch[0].attrs?.turn_run_id;
      for (const message of scoped)
        if (
          runId &&
          message.attrs?.turn_id === query.id &&
          message.attrs.turn_run_id === runId
        )
          activeIds.add(message.id);
      const active = scoped.filter((m) => activeIds.has(m.id));
      const terminal = new Set(['success', 'failed', 'rejected', 'stopped']);
      const isPending = (m: Message) =>
        [
          MessageStatus.PENDING,
          MessageStatus.STREAMING,
          MessageStatus.INTERRUPTED,
        ].includes(m.status) ||
        (m.message.role === OpenAIMessageRole.TOOL &&
          m.attrs?.tool_call?.status === 'running');
      const pending = active.filter((m) => m.id !== query.id && isPending(m));
      const unresolved = active.some((m) =>
        m.message.tool_calls?.some(
          (call) =>
            !active.some(
              (tool) =>
                tool.message.tool_call_id === call.id &&
                (terminal.has(tool.attrs?.tool_call?.status) ||
                  [
                    MessageStatus.SUCCESS,
                    MessageStatus.FAILED,
                    MessageStatus.STOPPED,
                  ].includes(tool.status)),
            ),
        ),
      );
      if (
        !pending.length &&
        !unresolved &&
        !activeRun &&
        branch[0].attrs?.answer_timing?.status !== 'running'
      )
        return null;
      if (runId) {
        turn.attrs = {
          ...turn.attrs,
          stopped_runs: [
            ...new Set([...(turn.attrs?.stopped_runs ?? []), runId]),
          ],
        };
        await repo.save(turn);
      }
      for (const assistant of active.filter(
        (m) =>
          m.message.role === OpenAIMessageRole.ASSISTANT &&
          m.message.tool_calls?.length,
      )) {
        const message = await repo.findOneOrFail({
          where: { id: assistant.id },
          lock: { mode: 'pessimistic_write' },
        });
        message.attrs = {
          ...message.attrs,
          turn_status: 'stopped',
          ...(runId ? { stopped_run_id: runId } : {}),
        };
        await repo.save(message);
      }
      for (const candidate of pending) {
        const message = await repo.findOneOrFail({
          where: { id: candidate.id },
          lock: { mode: 'pessimistic_write' },
        });
        if (!isPending(message)) continue;
        message.status = MessageStatus.STOPPED;
        if (
          message.message.role === OpenAIMessageRole.TOOL &&
          !terminal.has(message.attrs?.tool_call?.status)
        ) {
          message.attrs = {
            ...message.attrs,
            tool_call: { ...message.attrs?.tool_call, status: 'stopped' },
          };
        }
        await repo.save(message);
      }
      // Serialize with create() on the same turn lock. Use the fresh rows,
      // not the branch snapshot: BOS may have won the race with Stop.
      if (
        activeRun &&
        runId &&
        branch[0].id === turn.id &&
        !turn.attrs?.tool_call?.decisions?.length &&
        !turn.attrs?.tool_call?.interrupts?.length &&
        !unresolved
      ) {
        const reply = scoped.find(
          (m) =>
            m.attrs?.turn_id === turn.id &&
            m.attrs?.turn_run_id === runId &&
            m.id !== turn.id,
        );
        if (reply?.attrs?.stopped_before_output) return reply;
        if (!reply && !scoped.some((m) => m.parentId === turn.id)) {
          return repo.save(
            repo.create({
              conversationId,
              userId: turn.userId,
              parentId: turn.id,
              message: { role: OpenAIMessageRole.ASSISTANT, content: '' },
              status: MessageStatus.STOPPED,
              attrs: {
                turn_id: turn.id,
                turn_run_id: runId,
                turn_status: 'stopped',
                stopped_run_id: runId,
                stopped_before_output: true,
              },
            }),
          );
        }
      }
      const stopped = await repo.findOneBy({ id: branch[0].id });
      const timing = stopped?.attrs?.answer_timing;
      if (stopped && timing && ['running', 'paused'].includes(timing.status)) {
        stopped.attrs = {
          ...stopped.attrs,
          answer_timing: endAnswerTiming(timing, 'stopped', stoppedAt),
        };
        await repo.save(stopped);
      }
      return stopped;
    });
  }

  async remove(conversationId: string, messageId: string, user: User) {
    return await this.messageRepository.softDelete({
      id: messageId,
      conversationId,
      userId: user.id,
    });
  }
}
