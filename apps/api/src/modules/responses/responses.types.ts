export interface SubmittedAnswer {
  questionId: string;
  optionIds: string[];
  text?: string;
}

export interface SubmitResponseInput {
  version: number;
  answers: SubmittedAnswer[];
}

export interface IResponse {
  surveyId: Types.ObjectId;
  surveyVersion: number;
  submittedByUserId?: Types.ObjectId;
  answers: SubmittedAnswer[];
  submittedAt: Date;
}

import type { Types } from "mongoose";
