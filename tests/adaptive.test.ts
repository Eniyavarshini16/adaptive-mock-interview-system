import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeWeightedScore,
  decideNextQuestionStrategy,
  deriveReadinessLevel,
  selectNextSkill,
  stepDifficulty,
} from "../src/lib/adaptive";
import { ConcurrencyAndRateLimiter } from "../src/lib/rate-limiter";
import {
  AIEvaluationSchema,
  AIQuestionSchema,
  extractJsonObject,
} from "../src/lib/schemas";

describe("Adaptive Question Engine", () => {
  it("escalates difficulty and deepens on a strong answer (>= 8.0)", () => {
    const decision = decideNextQuestionStrategy({
      currentDifficulty: "medium",
      skills: ["Node.js", "Databases"],
      latestScore: 8.8,
      latestEvaluation: {
        correctness: 9,
        depth: 8.5,
        relevance: 9,
        missingConcepts: [],
      },
      history: [{ skillFocus: "Node.js", difficulty: "medium", overallScore: 8.8 }],
    });

    assert.equal(decision.action, "deepen");
    assert.equal(decision.nextDifficulty, "hard");
    assert.equal(decision.targetSkill, "Databases");
  });

  it("lowers difficulty and simplifies on a weak answer (< 5.5)", () => {
    const decision = decideNextQuestionStrategy({
      currentDifficulty: "hard",
      skills: ["TypeScript", "System Design"],
      latestScore: 3.4,
      latestEvaluation: {
        correctness: 3,
        depth: 2.5,
        relevance: 5.5,
        missingConcepts: ["event loop", "backpressure"],
      },
      history: [{ skillFocus: "TypeScript", difficulty: "hard", overallScore: 3.4 }],
    });

    assert.equal(decision.action, "simplify");
    assert.equal(decision.nextDifficulty, "medium");
    // Weak answer stays on the same skill to rebuild fundamentals
    assert.equal(decision.targetSkill, "TypeScript");
    assert.match(decision.focusDirective, /event loop/);
  });

  it("maintains difficulty and targets weakest dimension on a moderate answer", () => {
    const decision = decideNextQuestionStrategy({
      currentDifficulty: "medium",
      skills: ["SQL", "Caching"],
      latestScore: 6.5,
      latestEvaluation: {
        correctness: 7.5,
        depth: 4.5,
        relevance: 7.8,
        missingConcepts: ["index selectivity"],
      },
      history: [{ skillFocus: "SQL", difficulty: "medium", overallScore: 6.5 }],
    });

    assert.equal(decision.action, "reinforce");
    assert.equal(decision.nextDifficulty, "medium");
    assert.equal(decision.weakestDimension, "depth");
    assert.equal(decision.targetSkill, "Caching");
  });

  it("escalates after two consecutive solid answers (>= 7.5)", () => {
    const decision = decideNextQuestionStrategy({
      currentDifficulty: "medium",
      skills: ["React", "TypeScript"],
      latestScore: 7.7,
      latestEvaluation: {
        correctness: 7.8,
        depth: 7.5,
        relevance: 7.8,
        missingConcepts: [],
      },
      history: [
        { skillFocus: "React", difficulty: "medium", overallScore: 7.6 },
        { skillFocus: "TypeScript", difficulty: "medium", overallScore: 7.7 },
      ],
    });

    assert.equal(decision.action, "deepen");
    assert.equal(decision.nextDifficulty, "hard");
  });

  it("clamps difficulty cleanly at easy and expert boundaries", () => {
    assert.equal(stepDifficulty("easy", -1), "easy");
    assert.equal(stepDifficulty("expert", 1), "expert");

    const topBoundary = decideNextQuestionStrategy({
      currentDifficulty: "expert",
      skills: ["Distributed Systems"],
      latestScore: 9.5,
      latestEvaluation: {
        correctness: 9.5,
        depth: 9.5,
        relevance: 9.5,
        missingConcepts: [],
      },
      history: [
        { skillFocus: "Distributed Systems", difficulty: "expert", overallScore: 9.5 },
      ],
    });
    assert.equal(topBoundary.nextDifficulty, "expert");
    assert.equal(topBoundary.action, "deepen");
    assert.match(topBoundary.reason, /already at expert/i);

    const lowBoundary = decideNextQuestionStrategy({
      currentDifficulty: "easy",
      skills: ["SQL"],
      latestScore: 2.0,
      latestEvaluation: {
        correctness: 2,
        depth: 1.5,
        relevance: 3,
        missingConcepts: ["primary keys"],
      },
      history: [{ skillFocus: "SQL", difficulty: "easy", overallScore: 2.0 }],
    });
    assert.equal(lowBoundary.nextDifficulty, "easy");
    assert.equal(lowBoundary.action, "simplify");
    assert.match(lowBoundary.reason, /already at easy/i);
  });

  it("revisits the lowest-scoring skill once all skills have been asked", () => {
    const nextSkill = selectNextSkill(
      ["Node.js", "PostgreSQL", "Docker"],
      [
        { skillFocus: "Node.js", overallScore: 8.5 },
        { skillFocus: "PostgreSQL", overallScore: 4.5 },
        { skillFocus: "Docker", overallScore: 7.0 },
      ],
      "reinforce"
    );
    assert.equal(nextSkill, "PostgreSQL");
  });

  it("computes weighted score and readiness levels accurately", () => {
    assert.equal(computeWeightedScore(10, 10, 10), 10);
    assert.equal(computeWeightedScore(8, 6, 10), 7.7); // 3.6 + 2.1 + 2.0
    assert.equal(computeWeightedScore(15, -3, 5), 5.5); // clamped: 4.5 + 0 + 1.0
    assert.equal(deriveReadinessLevel(9.0), "Strong Hire Signal");
    assert.equal(deriveReadinessLevel(7.2), "Interview Ready");
    assert.equal(deriveReadinessLevel(5.5), "Developing");
    assert.equal(deriveReadinessLevel(3.0), "Needs Foundation");
  });
});

describe("AI Output Validation & Parsing", () => {
  it("extracts JSON cleanly even if wrapped in markdown fences", () => {
    const raw = '```json\n{"correctness": 8, "depth": 7, "relevance": 9, "feedback": "Good solid explanation overall."}\n```';
    const parsed = extractJsonObject(raw);
    const result = AIEvaluationSchema.safeParse(parsed);
    assert.equal(result.success, true);
  });

  it("rejects out-of-range AI scores", () => {
    const bad = AIEvaluationSchema.safeParse({
      correctness: 12,
      depth: 7,
      relevance: 8,
      feedback: "Invalid score test",
    });
    assert.equal(bad.success, false);
  });

  it("validates structured generated questions", () => {
    const ok = AIQuestionSchema.safeParse({
      text: "How do database indexes improve read latency and what write trade-offs do they introduce?",
      skillFocus: "Databases",
      difficulty: "medium",
      questionType: "practical",
      expectedTopics: ["B-tree", "write amplification"],
    });
    assert.equal(ok.success, true);
  });
});

describe("Concurrency & Rate Limiter", () => {
  it("never exceeds maxConcurrency under burst load", async () => {
    const limiter = new ConcurrencyAndRateLimiter(3, 500);
    let inFlight = 0;
    let peakInFlight = 0;

    await Promise.all(
      Array.from({ length: 15 }, () =>
        limiter.run(async () => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 15));
          inFlight -= 1;
        })
      )
    );

    assert.equal(peakInFlight <= 3, true);
    assert.equal(inFlight, 0);
  });
});
