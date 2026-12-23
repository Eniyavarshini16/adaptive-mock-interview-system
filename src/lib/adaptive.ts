import type {
  AdaptiveDecision,
  DifficultyLevel,
  EvaluationResult,
  FinalReport,
} from "@/types/interview";

export const DIFFICULTY_ORDER: readonly DifficultyLevel[] = [
  "easy",
  "medium",
  "hard",
  "expert",
] as const;

export const SCORE_THRESHOLDS = {
  STRONG: 8.0,
  MOMENTUM_UP: 7.5,
  WEAK: 5.5,
} as const;

export function difficultyToIndex(level: DifficultyLevel): number {
  return DIFFICULTY_ORDER.indexOf(level);
}

export function indexToDifficulty(index: number): DifficultyLevel {
  const clamped = Math.max(0, Math.min(DIFFICULTY_ORDER.length - 1, index));
  return DIFFICULTY_ORDER[clamped];
}

export function stepDifficulty(
  current: DifficultyLevel,
  delta: -1 | 0 | 1
): DifficultyLevel {
  return indexToDifficulty(difficultyToIndex(current) + delta);
}

/**
 * Computes weighted overall score from the three evaluation dimensions.
 * Correctness carries the most weight, followed by depth and relevance.
 */
export function computeWeightedScore(
  correctness: number,
  depth: number,
  relevance: number
): number {
  const clamp = (n: number) => Math.max(0, Math.min(10, n));
  const raw = clamp(correctness) * 0.45 + clamp(depth) * 0.35 + clamp(relevance) * 0.2;
  return Math.round(raw * 10) / 10;
}

export function deriveReadinessLevel(
  overallScore: number
): FinalReport["readinessLevel"] {
  if (overallScore >= 8.5) return "Strong Hire Signal";
  if (overallScore >= 7.0) return "Interview Ready";
  if (overallScore >= 5.0) return "Developing";
  return "Needs Foundation";
}

export interface AdaptiveContext {
  currentDifficulty: DifficultyLevel;
  skills: string[];
  latestScore: number;
  latestEvaluation: Pick<
    EvaluationResult,
    "correctness" | "depth" | "relevance" | "missingConcepts"
  >;
  history: Array<{
    skillFocus: string;
    difficulty: DifficultyLevel;
    overallScore: number;
  }>;
}

function findWeakestDimension(
  evaluation: Pick<EvaluationResult, "correctness" | "depth" | "relevance">
): "correctness" | "depth" | "relevance" {
  const entries: Array<["correctness" | "depth" | "relevance", number]> = [
    ["correctness", evaluation.correctness],
    ["depth", evaluation.depth],
    ["relevance", evaluation.relevance],
  ];
  entries.sort((a, b) => a[1] - b[1]);
  return entries[0][0];
}

/**
 * Selects which skill to test next:
 * 1. Prioritize skills from the student's list that haven't been asked yet.
 * 2. If all skills were asked, revisit the skill with the lowest average score.
 */
export function selectNextSkill(
  skills: string[],
  history: Array<{ skillFocus: string; overallScore: number }>,
  latestAction: "deepen" | "reinforce" | "simplify"
): string {
  if (skills.length === 0) return "General Engineering";
  if (skills.length === 1) return skills[0];

  // If the answer was weak and we want to simplify, stay on the same skill to reinforce foundations
  const lastEntry = history[history.length - 1];
  if (latestAction === "simplify" && lastEntry) {
    const match = skills.find(
      (s) => s.toLowerCase() === lastEntry.skillFocus.toLowerCase()
    );
    if (match) return match;
  }

  const normalizedCounts = new Map<string, number>();
  const scoreSums = new Map<string, number>();

  for (const skill of skills) {
    const key = skill.toLowerCase();
    normalizedCounts.set(key, 0);
    scoreSums.set(key, 0);
  }

  for (const item of history) {
    const key = item.skillFocus.toLowerCase();
    if (normalizedCounts.has(key)) {
      normalizedCounts.set(key, (normalizedCounts.get(key) ?? 0) + 1);
      scoreSums.set(key, (scoreSums.get(key) ?? 0) + item.overallScore);
    }
  }

  // First pick any skill not asked yet
  const unasked = skills.find((s) => (normalizedCounts.get(s.toLowerCase()) ?? 0) === 0);
  if (unasked) return unasked;

  // Otherwise pick the skill with the lowest average score (tie-break by fewest questions)
  let chosen = skills[0];
  let lowestAvg = Infinity;
  let fewestCount = Infinity;

  for (const skill of skills) {
    const key = skill.toLowerCase();
    const count = normalizedCounts.get(key) ?? 0;
    const avg = count > 0 ? (scoreSums.get(key) ?? 0) / count : 0;
    if (avg < lowestAvg || (avg === lowestAvg && count < fewestCount)) {
      lowestAvg = avg;
      fewestCount = count;
      chosen = skill;
    }
  }

  return chosen;
}

/**
 * Pure, deterministic adaptive policy engine.
 * Decides the next difficulty level, pedagogical action, target skill, and prompt directive
 * strictly from server-verified evaluation scores and session history.
 */
export function decideNextQuestionStrategy(context: AdaptiveContext): AdaptiveDecision {
  const { currentDifficulty, skills, latestScore, latestEvaluation, history } = context;
  const weakestDimension = findWeakestDimension(latestEvaluation);
  const previousScore =
    history.length >= 2 ? history[history.length - 2].overallScore : null;

  let action: AdaptiveDecision["action"];
  let delta: -1 | 0 | 1;
  let reason: string;
  let focusDirective: string;

  if (latestScore >= SCORE_THRESHOLDS.STRONG) {
    action = "deepen";
    delta = 1;
    const nextDiff = stepDifficulty(currentDifficulty, delta);
    if (nextDiff === currentDifficulty) {
      reason = `Strong answer (${latestScore}/10) already at expert level; probing senior-level architecture and trade-offs.`;
      focusDirective =
        "Ask a stretch question involving production scale, failure modes, edge cases, or architectural trade-offs.";
    } else {
      reason = `Strong answer (${latestScore}/10); escalating difficulty from ${currentDifficulty} to ${nextDiff} to test deeper mastery.`;
      focusDirective =
        "Ask a deeper, more challenging follow-up probing internals, scalability, performance, or nuanced trade-offs.";
    }
  } else if (
    latestScore >= SCORE_THRESHOLDS.MOMENTUM_UP &&
    previousScore !== null &&
    previousScore >= SCORE_THRESHOLDS.MOMENTUM_UP
  ) {
    action = "deepen";
    delta = 1;
    const nextDiff = stepDifficulty(currentDifficulty, delta);
    reason = `Consistent strong performance (${previousScore}/10 and ${latestScore}/10); stepping difficulty from ${currentDifficulty} to ${nextDiff}.`;
    focusDirective =
      "Step up complexity slightly with a real-world scenario requiring applied reasoning.";
  } else if (latestScore < SCORE_THRESHOLDS.WEAK) {
    action = "simplify";
    delta = -1;
    const nextDiff = stepDifficulty(currentDifficulty, delta);
    const missingHint =
      latestEvaluation.missingConcepts.length > 0
        ? ` Gently revisit: ${latestEvaluation.missingConcepts.slice(0, 2).join(", ")}.`
        : "";
    if (nextDiff === currentDifficulty) {
      reason = `Weak answer (${latestScore}/10) already at easy level; scaffolding with a simpler foundational example.`;
      focusDirective = `Ask a clear, approachable foundational question with a concrete example to rebuild confidence.${missingHint}`;
    } else {
      reason = `Weak answer (${latestScore}/10); lowering difficulty from ${currentDifficulty} to ${nextDiff} for a simpler follow-up.`;
      focusDirective = `Simplify the follow-up to verify core fundamentals around ${weakestDimension} before increasing complexity.${missingHint}`;
    }
  } else {
    action = "reinforce";
    delta = 0;
    reason = `Moderate answer (${latestScore}/10); holding at ${currentDifficulty} and targeting ${weakestDimension}.`;
    focusDirective = `Ask a practical question at ${currentDifficulty} level that specifically strengthens the candidate's ${weakestDimension}.`;
  }

  const nextDifficulty = stepDifficulty(currentDifficulty, delta);
  const targetSkill = selectNextSkill(skills, history, action);

  return {
    nextDifficulty,
    action,
    targetSkill,
    weakestDimension,
    focusDirective,
    reason,
  };
}
