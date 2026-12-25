import type { InteractionAnswers } from "./protocol";
import {
  CONFIRM_ONLY_INTERACTIONS,
  collectAgyWaitingInteractions,
  isMatchingAgyInteractionId,
  normalizeAgyTrajectoryQuestions,
  parseAgyTrajectoryAskQuestionStatus,
  parseAgyTrajectoryInteractionStatus,
  type AgyAskQuestionItem,
  type AgyAskQuestionOption,
  type AgyInteractionType,
  type AgyPendingResolvedDetail,
  type AgyPendingWaitingDetail,
  type AgyTrajectoryAskQuestionStatus,
  type AgyTrajectoryInteractionStatus,
  type AgyTrajectoryStep,
} from "./agy-interact-parser";

export {
  collectAgyWaitingInteractions,
  isMatchingAgyInteractionId,
  normalizeAgyTrajectoryQuestions,
  parseAgyTrajectoryAskQuestionStatus,
  parseAgyTrajectoryInteractionStatus,
  type AgyAskQuestionItem,
  type AgyAskQuestionOption,
  type AgyInteractionType,
  type AgyPendingResolvedDetail,
  type AgyPendingWaitingDetail,
  type AgyTrajectoryAskQuestionStatus,
  type AgyTrajectoryInteractionStatus,
  type AgyTrajectoryStep,
};

export interface AgyAskQuestionResponseItem {
  question: string;
  options: AgyAskQuestionOption[];
  isMultiSelect: boolean;
  selectedOptionIds: string[];
  writeInResponse: string;
  skipped: boolean;
}

export interface AgyHandleUserInteractionBody {
  cascadeId: string;
  interaction: Record<string, unknown>;
}

const RECOMMENDED_BADGE_RE =
  /(?:^\s*(?:\(\s*recommended\s*\)|\[\s*recommended\s*\]|（\s*推荐\s*）|【\s*推荐\s*】)\s*|\s*(?:\(\s*recommended\s*\)|\[\s*recommended\s*\]|（\s*推荐\s*）|【\s*推荐\s*】)\s*$)/gi;

function normalizeTextForMatch(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function stripRecommendedBadge(text: string): string {
  let cur = text.trim();
  for (let i = 0; i < 3; i++) {
    const next = cur.replace(RECOMMENDED_BADGE_RE, "").trim();
    if (next === cur) break;
    cur = next;
  }
  return normalizeTextForMatch(cur);
}

/**
 * Matches a user answer token against preset Antigravity ask_question options:
 * 1) exact text, 2) whitespace/case-normalized text, 3) text ignoring `(Recommended)` / `（推荐）`
 * badges, 4) exact option.id, 5) 1-based numeric index (1..N), 6) numbered prefix like `1. Foo`.
 */
export function matchAgyOptionId(rawValue: string, options: AgyAskQuestionOption[]): string | null {
  const trimmed = rawValue.trim();
  if (!trimmed || options.length === 0) return null;

  const exactText = options.find((opt) => opt.text === trimmed);
  if (exactText) return exactText.id;

  const norm = normalizeTextForMatch(trimmed);
  const normText = options.find((opt) => normalizeTextForMatch(opt.text) === norm);
  if (normText) return normText.id;

  const stripped = stripRecommendedBadge(trimmed);
  if (stripped) {
    const badgeHit = options.find((opt) => stripRecommendedBadge(opt.text) === stripped);
    if (badgeHit) return badgeHit.id;
  }

  const exactId = options.find((opt) => opt.id === trimmed);
  if (exactId) return exactId.id;

  if (/^\d+$/.test(trimmed)) {
    const num = Number.parseInt(trimmed, 10);
    if (num >= 1 && num <= options.length) return options[num - 1].id;
  }

  const numberedPrefix = trimmed.match(/^\d+[.)、]\s*(.+)$/);
  if (numberedPrefix?.[1]) {
    const body = stripRecommendedBadge(numberedPrefix[1]);
    if (body) {
      const hit = options.find((opt) => stripRecommendedBadge(opt.text) === body);
      if (hit) return hit.id;
    }
  }
  return null;
}

function extractRawAnswersForQuestion(
  questions: AgyAskQuestionItem[],
  questionIdx: number,
  answers?: InteractionAnswers,
): string[] {
  const q = questions[questionIdx];
  if (answers === undefined || answers === null) return [];
  if (typeof answers === "string") {
    return questionIdx === 0 && answers.trim() ? [answers.trim()] : [];
  }
  if (Array.isArray(answers)) {
    if (questions.length === 1) {
      return answers
        .flatMap((v) => (Array.isArray(v) ? v : [v]))
        .map((v) => String(v ?? "").trim())
        .filter(Boolean);
    }
    const entry = answers[questionIdx];
    if (Array.isArray(entry)) {
      return entry.map((v) => String(v ?? "").trim()).filter(Boolean);
    }
    const trimmed =
      typeof entry === "string"
        ? entry.trim()
        : entry !== undefined && entry !== null
          ? String(entry).trim()
          : "";
    return trimmed ? [trimmed] : [];
  }
  if (typeof answers === "object") {
    const entries = Object.entries(answers);
    let rawVal: string | string[] | undefined;
    if (Object.hasOwn(answers, q.question)) {
      rawVal = answers[q.question];
    } else {
      const targetNorm = normalizeTextForMatch(q.question);
      const normHit = entries.find(([k]) => normalizeTextForMatch(k) === targetNorm);
      if (normHit) {
        rawVal = normHit[1];
      } else {
        const useOneBasedIndex = !Object.hasOwn(answers, "0") && Object.hasOwn(answers, "1");
        const indexKey = String(useOneBasedIndex ? questionIdx + 1 : questionIdx);
        if (Object.hasOwn(answers, indexKey)) {
          rawVal = answers[indexKey];
        } else {
          const qKey = entries.find(
            ([k]) => k.toLowerCase() === `q${questionIdx + 1}` || k.toLowerCase() === `a${questionIdx + 1}`,
          );
          if (qKey) rawVal = qKey[1];
        }
      }
    }
    if (Array.isArray(rawVal)) return rawVal.map((v) => String(v ?? "").trim()).filter(Boolean);
    if (typeof rawVal === "string" && rawVal.trim()) return [rawVal.trim()];
  }
  return [];
}

export function buildAgyAskQuestionInteractionPayload(params: {
  nativeId: string;
  trajectoryId: string;
  stepIndex: number;
  questions: AgyAskQuestionItem[];
  action: "answer" | "reject";
  answers?: InteractionAnswers;
  message?: string;
}): { ok: true; body: AgyHandleUserInteractionBody } | { ok: false; error: string } {
  if (params.action === "reject") {
    return {
      ok: true,
      body: {
        cascadeId: params.nativeId,
        interaction: {
          trajectoryId: params.trajectoryId,
          stepIndex: params.stepIndex,
          askQuestion: { responses: [], cancelled: true },
        },
      },
    };
  }

  const trimmedMsg = typeof params.message === "string" ? params.message.trim() : "";
  const responses: AgyAskQuestionResponseItem[] = params.questions.map((q, idx) => {
    const rawValues = extractRawAnswersForQuestion(params.questions, idx, params.answers);
    const selectedOptionIds: string[] = [];
    const writeInParts: string[] = [];

    for (const raw of rawValues) {
      const matchedId = matchAgyOptionId(raw, q.options);
      if (matchedId) {
        if (q.isMultiSelect) {
          if (!selectedOptionIds.includes(matchedId)) selectedOptionIds.push(matchedId);
        } else if (selectedOptionIds.length === 0) {
          selectedOptionIds.push(matchedId);
        }
        continue;
      }
      if (q.isMultiSelect && /[,，;\n]/.test(raw)) {
        const tokens = raw.split(/[,，;\n]+/).map((t) => t.trim()).filter(Boolean);
        if (tokens.length > 1) {
          const mapped = tokens.map((t) => matchAgyOptionId(t, q.options));
          if (mapped.every((id): id is string => Boolean(id))) {
            for (const id of mapped) {
              if (!selectedOptionIds.includes(id)) selectedOptionIds.push(id);
            }
            continue;
          }
        }
      }
      writeInParts.push(raw);
    }

    return {
      question: q.question,
      options: q.options.map((opt) => ({ id: opt.id, text: opt.text })),
      isMultiSelect: q.isMultiSelect,
      selectedOptionIds,
      writeInResponse: writeInParts.join("\n").trim(),
      skipped: selectedOptionIds.length === 0 && writeInParts.length === 0,
    };
  });

  if (trimmedMsg && responses.length > 0) {
    const unanswered = responses.map((r, i) => (r.skipped ? i : -1)).filter((i) => i >= 0);
    const targetIdx =
      responses.length === 1
        ? 0
        : unanswered.length > 0
          ? unanswered[0]
          : responses.length - 1;
    const target = responses[targetIdx];
    const existing = target.writeInResponse.trim();
    target.writeInResponse = !existing
      ? trimmedMsg
      : existing === trimmedMsg
        ? existing
        : `${existing}\n${trimmedMsg}`;
    target.skipped = false;
  }

  if (!responses.some((r) => !r.skipped)) {
    return { ok: false, error: "Answering ask_question requires --answers or --message." };
  }

  return {
    ok: true,
    body: {
      cascadeId: params.nativeId,
      interaction: {
        trajectoryId: params.trajectoryId,
        stepIndex: params.stepIndex,
        askQuestion: { responses, cancelled: false },
      },
    },
  };
}

/**
 * Universal payload builder for all supported Antigravity `CascadeUserInteraction` oneof types.
 */
export function buildAgyUserInteractionPayload(params: {
  nativeId: string;
  waiting: AgyPendingWaitingDetail;
  action: "approve" | "reject" | "answer";
  answers?: InteractionAnswers;
  message?: string;
}): { ok: true; body: AgyHandleUserInteractionBody } | { ok: false; error: string } {
  const { waiting, action, nativeId } = params;
  const base = { trajectoryId: waiting.trajectoryId, stepIndex: waiting.stepIndex };

  if (waiting.interactionType === "askQuestion") {
    if (action === "approve") {
      return { ok: false, error: "Action 'approve' is not valid for ask_question; use 'answer' or 'reject'." };
    }
    return buildAgyAskQuestionInteractionPayload({
      nativeId,
      trajectoryId: waiting.trajectoryId,
      stepIndex: waiting.stepIndex,
      questions: waiting.questions,
      action,
      answers: params.answers,
      message: params.message,
    });
  }

  if (action === "answer") {
    return {
      ok: false,
      error: "Action 'answer' is only supported for ask_question interactions; use 'approve' or 'reject'.",
    };
  }

  const allow = action === "approve";
  const trimmedMsg = typeof params.message === "string" ? params.message.trim() : "";

  if (waiting.interactionType === "runCommand") {
    const cmdLine = waiting.proposedCommandLine ?? "";
    return {
      ok: true,
      body: {
        cascadeId: nativeId,
        interaction: {
          ...base,
          runCommand: {
            confirm: allow,
            ...(cmdLine ? { proposedCommandLine: cmdLine, submittedCommandLine: cmdLine } : {}),
          },
        },
      },
    };
  }

  if (waiting.interactionType === "permission") {
    return {
      ok: true,
      body: {
        cascadeId: nativeId,
        interaction: {
          ...base,
          permission: {
            allow,
            scope: "PERMISSION_SCOPE_ONCE",
            ...(!allow && trimmedMsg ? { userDenyInstruction: trimmedMsg } : {}),
          },
        },
      },
    };
  }

  if (waiting.interactionType === "filePermission") {
    return {
      ok: true,
      body: {
        cascadeId: nativeId,
        interaction: {
          ...base,
          filePermission: {
            allow,
            scope: "PERMISSION_SCOPE_ONCE",
            ...(waiting.absolutePathUri ? { absolutePathUri: waiting.absolutePathUri } : {}),
          },
        },
      },
    };
  }

  if (CONFIRM_ONLY_INTERACTIONS.some((d) => d.camel === waiting.interactionType)) {
    return {
      ok: true,
      body: {
        cascadeId: nativeId,
        interaction: { ...base, [waiting.interactionType]: { confirm: allow } },
      },
    };
  }

  if (waiting.interactionType === "deploy" && !allow) {
    return {
      ok: true,
      body: { cascadeId: nativeId, interaction: { ...base, deploy: { cancel: true } } },
    };
  }

  return {
    ok: false,
    error: `当前 Antigravity 交互类型 '${waiting.interactionType}' 暂不支持远程审批，请在桌面端完成`,
  };
}
