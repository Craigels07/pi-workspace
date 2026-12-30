// What an error means for the choice of model. "limit": the plan or credit is used up, so go to the
// next model at once. "busy": a passing fault, so go if it happens twice. "missing": the model is
// gone, which the owner must fix. Anything else, and anything unknown: stay on the model.
//
// An error can quote the user's own text, so words count only where they can be trusted: a status, an
// error type, a known sentence at the start, or any words once the status says that a limit was hit.
import { isContextOverflow, isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";

export type FailureKind = "limit" | "busy" | "missing" | undefined;

// From Pi's provider code (openai-codex-responses.js, retry.js), the providers, and proxies in front of them.
const limitTypes =
  /^(usage_limit_reached|usage_not_included|insufficient_quota|billing_error|payment_required|key_budget_exceeded|(Go|Free)UsageLimitError|subscription_sharing\w*_usage_limit_exceeded|4006|1308)$/;
const limitSentences = [
  "Your credit balance is too low", // Anthropic, as an invalid request
  "You have reached your specified API usage limits", // the same
  "You have hit your ChatGPT usage limit", // Pi's words for a used-up ChatGPT plan
  "The usage limit has been reached", // the ChatGPT backend's own
  "You exceeded your current quota", // OpenAI and Google
  "You have no credits remaining", // OpenAI
];
// Only with status 429.
const limitWords =
  /usage.?limit|quota|credit|billing|out of budget|available balance|over (its|their) (daily budget|rate-limit windows)|free allocation/i;

const signInTypes = /^(authentication_error|permission_error|invalid_api_key|invalid_grant|unauthorized|upstream_auth_missing|UNAUTHENTICATED|PERMISSION_DENIED)$/;
const signInWords = /^(no api key for provider|provider is not configured|authentication failed|invalid.{0,3}api.?key|no account configured)|token refresh failed|cannot refresh its token/i;

const invalidTypes = /^(invalid_request_error|INVALID_ARGUMENT|FAILED_PRECONDITION|not_found_error|NOT_FOUND|model_not_found)$/;
const invalidWords = /^(codex error: )?(invalid|unsupported|unknown|missing)\b/i;

// `httpStatus` is the status of the response, if Pi reported one. Not every error text holds it.
export function failureKind(text = "", httpStatus?: number): FailureKind {
  const { status: ownStatus, types, messages, broken } = read(text);
  const has = (pattern: RegExp) => types.some((type) => pattern.test(type));
  const says = (pattern: RegExp) => messages.some((message) => pattern.test(message));
  const status = httpStatus ?? ownStatus ?? (has(invalidTypes) ? 400 : undefined);
  const atLimit = status === 402 || status === 429;
  // In JSON that cannot be parsed, a type may belong to the request that the error quotes.
  const typesCount = !(broken && (status === 400 || status === 404 || status === 422));

  if (status === 401 || status === 403 || has(signInTypes) || (!atLimit && says(signInWords))) return;
  const failure = { role: "assistant", stopReason: "error", errorMessage: text } as AssistantMessage;
  if (isContextOverflow(failure)) return; // Pi shortens the session instead.
  if (status === 402 || (typesCount && has(limitTypes)) || messages.some((message) => limitSentences.some((sentence) => message.startsWith(sentence)))) return "limit";
  if (status === 429) return says(limitWords) ? "limit" : "busy";
  if (status === 410 || (has(/^model_not_found$/) && (status ?? 0) < 500) || (status === 404 && says(/^(model: |the model )/i))) return "missing";
  if (status !== undefined && status < 500 && status !== 408 && status !== 409 && status !== 425) return;
  if (status === undefined && says(invalidWords)) return;
  if (isRetryableAssistantError(failure)) return "busy";
}

// The parts of an error text such as `429 {"type":"error","error":{...}}` or `Mistral API error (402): {...}`.
function read(text: string) {
  // Pi names what failed first, for a summary.
  const rest = text.replace(/^(Summarization|Turn prefix summarization) failed: /, "");
  const start = /^(?:[A-Z][\w ]{0,40} error )?\(?([45]\d\d)\)?(?=[\s:]|$):?\s*/.exec(rest);
  const found = { status: start ? Number(start[1]) : undefined, types: [] as string[], messages: [] as string[], broken: false };
  const body = rest.slice(start?.[0].length ?? 0);

  const collect = (value: unknown, depth: number) => {
    if (typeof value !== "object" || value === null || depth > 4) return;
    if (Array.isArray(value)) return value.forEach((entry) => collect(entry, depth + 1));
    const { type, code, status, message, error, errors, raw_status_code } = value as Record<string, unknown>;
    for (const name of [type, code, status]) if (typeof name === "string" || typeof name === "number") found.types.push(String(name));
    // Some send the HTTP status inside.
    found.status ??= [raw_status_code, status, code].map(Number).find((number) => Number.isInteger(number) && number >= 400 && number < 600);
    if (typeof message === "string") collectText(message, depth + 1);
    if (typeof error === "string") collectText(error, depth + 1);
    collect(error, depth + 1);
    collect(errors, depth + 1);
  };
  // Google's messages can hold another JSON error.
  const collectText = (part: string, depth: number) => {
    const json = parse(part);
    const pieces = json ? [json] : /^[{[]/.test(part) ? fields(part) : [];
    if (!json && pieces.length > 0) found.broken = true;
    pieces.forEach((piece) => collect(piece, depth));
    if (pieces.length === 0) found.messages.push(part.replace(/^Codex error: /, ""));
  };
  collectText(body, 0);
  return found;
}

function parse(text: string): object | undefined {
  if (!/^[{[]/.test(text)) return;
  try {
    return JSON.parse(text);
  } catch {
    // Cut short, or with more text behind it.
  }
}

// The same fields from JSON that cannot be parsed. Quotes inside a text have a backslash, so a field
// that is only quoted there is not found. Only the first message counts, and it may be cut short.
function fields(text: string): object[] {
  const found: object[] = [...text.matchAll(/(?<!\\)"(type|code|status|raw_status_code)"\s*:\s*(?:"([^"\\]*)"|(\d+))/g)].map(
    ([, name, word, number]) => ({ [name]: word ?? Number(number) }),
  );
  const message = /(?<!\\)"message"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(text);
  return message ? [...found, { message: message[1] }] : found;
}
