import { HttpStatus } from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { UpdateResourceDto } from 'omniboxd/namespace-resources/dto/update-resource.dto';
import { NamespaceResourcesService } from 'omniboxd/namespace-resources/namespace-resources.service';
import { isResourceRetry, Task } from 'omniboxd/tasks/tasks.entity';
import { isEmpty } from 'omniboxd/utils/is-empty';
import { Processor } from 'omniboxd/wizard/processors/processor.abstract';

export class GenerateTitleProcessor extends Processor {
  constructor(
    private readonly namespaceResourcesService: NamespaceResourcesService,
    private readonly i18n: I18nService,
  ) {
    super();
  }

  async process(task: Task): Promise<Record<string, any>> {
    const resourceId = task.payload?.resource_id || task.payload?.resourceId;
    if (!resourceId) {
      const message = this.i18n.t('wizard.errors.invalidTaskPayload');
      throw new AppException(
        message,
        'INVALID_TASK_PAYLOAD',
        HttpStatus.BAD_REQUEST,
      );
    }

    if (task.exception && !isEmpty(task.exception)) {
      // Handle task exceptions - could log error or update resource with error state
      return {};
    } else if (task.output && task.output.title) {
      // Process title from external service output
      const generatedTitle = task.output.title;

      if (typeof generatedTitle === 'string' && generatedTitle.trim()) {
        // Update the resource with generated title
        await this.namespaceResourcesService.update(
          task.namespaceId,
          task.userId,
          resourceId,
          Object.assign(new UpdateResourceDto(), {
            namespaceId: task.namespaceId,
            name: generatedTitle.trim(),
          }),
          {
            // AI-generated titles may collide with an existing resource.
            autoRenameOnConflict: true,
            skipAttribution: true,
            preserveUpdatedAt: isResourceRetry(task),
          },
        );

        return { resourceId, title: generatedTitle.trim() };
      }
    }

    return {};
  }
}
