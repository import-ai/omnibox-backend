import { IsIn, IsUUID } from 'class-validator';
import { i18nValidationMessage } from 'nestjs-i18n';

const feedbackStates = ['like', 'dislike', 'none'] as const;
export type FeedbackState = (typeof feedbackStates)[number];

export interface AnswerFeedback {
  state: FeedbackState;
  revision: number;
}

export interface AnswerFeedbackResponseDto {
  operation_id: string;
  previous_state: FeedbackState;
  state: FeedbackState;
  changed: boolean;
  saved_at: string;
  feedback: AnswerFeedback;
}

export class AnswerFeedbackRequestDto {
  @IsIn(feedbackStates, {
    message: i18nValidationMessage('validation.errors.isIn'),
  })
  state: FeedbackState;

  @IsUUID('4', {
    message: i18nValidationMessage('validation.errors.isUUID'),
  })
  operation_id: string;
}
