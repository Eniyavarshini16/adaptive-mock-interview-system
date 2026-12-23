/**
 * Runs a full adaptive mock interview (Q1 -> Q4) and outputs a formatted markdown report
 * to samples/sample-interview.md.
 *
 * Uses live Gemini if GEMINI_API_KEY is configured and AI_PROVIDER=gemini,
 * otherwise runs in mock mode for reproducible offline verification.
 *
 * Usage:
 *   npm run sample-interview
 */

import fs from "node:fs";
import path from "node:path";
import { decideNextQuestionStrategy } from "../src/lib/adaptive";
import { isLiveGeminiConfigured } from "../src/lib/env";
import {
  evaluateAnswer,
  generateAdaptiveNextQuestion,
  generateFinalReport,
  generateQuestions,
} from "../src/lib/gemini";
import type { DifficultyLevel, EvaluationResult } from "../src/types/interview";

const SAMPLE_ANSWERS = [
  // Strong answer -> should escalate medium -> hard
  "In Node.js, I avoid blocking the event loop during I/O-heavy work by offloading slow external calls behind an asynchronous job queue and using bounded concurrency with AbortController timeouts. For retries, I apply exponential backoff with jitter only on retryable errors like HTTP 429 or 5xx to prevent thundering herds. The trade-off is eventual consistency on the client side, which I solve with lightweight status polling or server-sent events.",
  // Weak answer -> should simplify hard -> medium
  "I'm not sure about all the details, I usually just add an index if a query is slow.",
  // Solid moderate-to-strong answer -> should reinforce or step up
  "A composite index helps when queries filter on the leftmost prefix of the indexed columns, avoiding full table scans and keeping p95 latency predictable. However, every extra index adds write amplification and storage overhead, so I inspect EXPLAIN query plans before adding one and periodically remove unused indexes.",
  // Strong answer -> completes interview
  "To isolate failures across 500 concurrent student sessions, I scope every query and mutation strictly by studentId and sessionId inside database transactions, enforce unique constraints for idempotency, and run each student's AI job independently inside the queue so one timeout or malformed model response never crashes or blocks another student's interview.",
];

async function main() {
  const mode = isLiveGeminiConfigured() ? "live-gemini" : "mock";
  const targetRole = "Backend Software Engineer";
  const skills = ["Node.js", "Databases", "TypeScript", "System Design"];
  let currentDifficulty: DifficultyLevel = "medium";

  console.log(`Generating sample interview (${mode})...`);

  const [firstQ] = await generateQuestions({
    targetRole,
    skills,
    difficulty: currentDifficulty,
    count: 1,
  });

  const transcript: Array<{
    orderIndex: number;
    skillFocus: string;
    difficulty: DifficultyLevel;
    question: string;
    adaptationReason?: string;
    answer: string;
    evaluation: EvaluationResult;
    action: "deepen" | "reinforce" | "simplify" | "complete";
  }> = [];

  let activeQuestion = { ...firstQ, adaptationReason: "Opening question calibrated to medium difficulty." };

  for (let i = 0; i < SAMPLE_ANSWERS.length; i++) {
    const answer = SAMPLE_ANSWERS[i];
    const evaluation = await evaluateAnswer({
      targetRole,
      questionText: activeQuestion.text,
      skillFocus: activeQuestion.skillFocus,
      difficulty: activeQuestion.difficulty,
      expectedTopics: activeQuestion.expectedTopics,
      studentAnswer: answer,
    });

    const isLast = i === SAMPLE_ANSWERS.length - 1;
    let action: "deepen" | "reinforce" | "simplify" | "complete" = "complete";

    if (!isLast) {
      const history = transcript
        .map((t) => ({
          skillFocus: t.skillFocus,
          difficulty: t.difficulty,
          overallScore: t.evaluation.overallScore,
        }))
        .concat({
          skillFocus: activeQuestion.skillFocus,
          difficulty: activeQuestion.difficulty,
          overallScore: evaluation.overallScore,
        });

      const decision = decideNextQuestionStrategy({
        currentDifficulty,
        skills,
        latestScore: evaluation.overallScore,
        latestEvaluation: evaluation,
        history,
      });

      action = decision.action;
      transcript.push({
        orderIndex: i + 1,
        skillFocus: activeQuestion.skillFocus,
        difficulty: activeQuestion.difficulty,
        question: activeQuestion.text,
        adaptationReason: activeQuestion.adaptationReason,
        answer,
        evaluation,
        action,
      });

      currentDifficulty = decision.nextDifficulty;
      const nextQ = await generateAdaptiveNextQuestion({
        targetRole,
        skills,
        decision,
        previousQuestion: activeQuestion.text,
        previousAnswer: answer,
        previousEvaluation: evaluation,
        askedQuestions: transcript.map((t) => t.question),
      });
      activeQuestion = {
        ...nextQ,
        adaptationReason: nextQ.adaptationReason ?? decision.reason,
      };
    } else {
      transcript.push({
        orderIndex: i + 1,
        skillFocus: activeQuestion.skillFocus,
        difficulty: activeQuestion.difficulty,
        question: activeQuestion.text,
        adaptationReason: activeQuestion.adaptationReason,
        answer,
        evaluation,
        action: "complete",
      });
    }
  }

  const overallScore =
    Math.round(
      (transcript.reduce((sum, t) => sum + t.evaluation.overallScore, 0) /
        transcript.length) *
        10
    ) / 10;

  const report = await generateFinalReport({
    targetRole,
    skills,
    overallScore,
    transcript: transcript.map((t) => ({
      orderIndex: t.orderIndex,
      skillFocus: t.skillFocus,
      difficulty: t.difficulty,
      question: t.question,
      answer: t.answer,
      correctness: t.evaluation.correctness,
      depth: t.evaluation.depth,
      relevance: t.evaluation.relevance,
      overallScore: t.evaluation.overallScore,
      feedback: t.evaluation.feedback,
      action: t.action,
    })),
  });

  const md = [
    `# Sample Adaptive Mock Interview`,
    ``,
    `- **Target Role:** ${targetRole}`,
    `- **Skills:** ${skills.join(", ")}`,
    `- **Starting Difficulty:** medium`,
    `- **Generated With:** ${mode}`,
    `- **Overall Score:** **${report.overallScore}/10** (${report.readinessLevel})`,
    ``,
    `---`,
    ``,
    `## Interview Transcript & Adaptive Progression`,
    ``,
    ...transcript.flatMap((t) => [
      `### Question ${t.orderIndex} — \`${t.difficulty}\` | ${t.skillFocus}`,
      t.adaptationReason ? `> *Adaptation:* ${t.adaptationReason}` : "",
      ``,
      `**Q:** ${t.question}`,
      ``,
      `**Student Answer:** ${t.answer}`,
      ``,
      `**Evaluation Scores:** Correctness \`${t.evaluation.correctness}/10\` · Depth \`${t.evaluation.depth}/10\` · Relevance \`${t.evaluation.relevance}/10\` · **Overall \`${t.evaluation.overallScore}/10\`**`,
      ``,
      `**Feedback:** ${t.evaluation.feedback}`,
      ``,
      `**Next Adaptive Action:** \`${t.action}\``,
      ``,
      `---`,
      ``,
    ]),
    `## Final Report`,
    ``,
    `**Readiness Level:** ${report.readinessLevel}`,
    ``,
    `${report.summary}`,
    ``,
    `### Strengths`,
    ...report.strengths.map((s) => `- ${s}`),
    ``,
    `### Weak Areas`,
    ...(report.weakAreas.length > 0
      ? report.weakAreas.map((w) => `- ${w}`)
      : ["- None identified"]),
    ``,
    `### Improvement Suggestions`,
    ...report.improvementSuggestions.map((s) => `- ${s}`),
    ``,
    `### Skill Breakdown`,
    `| Skill | Average Score | Questions | Assessment |`,
    `| --- | ---: | ---: | --- |`,
    ...report.skillBreakdown.map(
      (s) => `| ${s.skill} | ${s.averageScore}/10 | ${s.questionsAsked} | ${s.assessment} |`
    ),
    ``,
  ]
    .filter((line) => line !== undefined)
    .join("\n");

  const outPath = path.join(process.cwd(), "samples", "sample-interview.md");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, md, "utf8");
  console.log(`✅ Saved sample interview to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
