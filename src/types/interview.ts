export type DifficultyLevel = "easy" | "medium" | "hard" | "expert";

export type SessionStatus = "INITIALIZING" | "IN_PROGRESS" | "COMPLETED" | "FAILED";

export type JobStatus = "PENDING" | "PROCESSING" | "COMPLETED" | "FAILED";

export type JobType =
  | "GENERATE_INITIAL_QUESTION"
  | "GENERATE_STANDALONE_QUESTIONS"
  | "EVALUATE_AND_ADAPT"
  | "GENERATE_REPORT";

export type AdaptationAction = "deepen" | "reinforce" | "simplify" | "complete";

export type QuestionType =
  | "conceptual"
  | "technical"
  | "practical"
  | "system-design"
  | "follow-up";

export interface GeneratedQuestion {
  text: string;
  skillFocus: string;
  difficulty: DifficultyLevel;
  questionType: QuestionType;
  expectedTopics: string[];
  adaptationReason?: string;
}

export interface EvaluationResult {
  correctness: number;
  depth: number;
  relevance: number;
  overallScore: number;
  feedback: string;
  strengths: string[];
  weaknesses: string[];
  improvementTips: string[];
  missingConcepts: string[];
}

export interface FinalReport {
  overallScore: number;
  readinessLevel: "Needs Foundation" | "Developing" | "Interview Ready" | "Strong Hire Signal";
  summary: string;
  strengths: string[];
  weakAreas: string[];
  improvementSuggestions: string[];
  skillBreakdown: Array<{
    skill: string;
    averageScore: number;
    questionsAsked: number;
    assessment: string;
  }>;
  difficultyProgression: Array<{
    orderIndex: number;
    difficulty: DifficultyLevel;
    score: number;
    action: AdaptationAction;
  }>;
}

export interface AdaptiveDecision {
  nextDifficulty: DifficultyLevel;
  action: Exclude<AdaptationAction, "complete">;
  targetSkill: string;
  weakestDimension: "correctness" | "depth" | "relevance";
  focusDirective: string;
  reason: string;
}

export interface SessionDTO {
  id: string;
  studentId: string;
  targetRole: string;
  skills: string[];
  initialDifficulty: DifficultyLevel;
  currentDifficulty: DifficultyLevel;
  maxQuestions: number;
  status: SessionStatus;
  overallScore: number | null;
  report: FinalReport | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  questions: Array<{
    id: string;
    orderIndex: number;
    text: string;
    skillFocus: string;
    difficulty: DifficultyLevel;
    questionType: string;
    adaptationReason: string | null;
    expectedTopics: string[];
    createdAt: string;
    answer: {
      id: string;
      content: string;
      correctnessScore: number | null;
      depthScore: number | null;
      relevanceScore: number | null;
      overallScore: number | null;
      feedback: string | null;
      strengths: string[];
      weaknesses: string[];
      nextAction: string | null;
      evaluationStatus: string;
      createdAt: string;
      evaluatedAt: string | null;
    } | null;
  }>;
}
