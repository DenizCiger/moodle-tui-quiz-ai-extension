#!/usr/bin/env node

const readline = require("node:readline");
const https = require("node:https");
const fs = require("node:fs");
const path = require("node:path");

const LOG_FILE = path.join(
  process.env.HOME || process.env.USERPROFILE || ".",
  ".config",
  "tui-moodle",
  "plugin-quiz-ai.log"
);
function logError(msg) {
  try {
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${msg}\n`);
  } catch (_) {}
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: false,
});

const REQUEST_TIMEOUT_MS = 8000;
const MAX_ATTEMPTS = 2;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`, () => {
    process.exit(0);
  });
}

function buildSystemPrompt() {
  return {
    systemInstruction: {
      parts: [
        {
          text: `You answer ordinary Moodle quiz questions. Return only the JSON object described below.

Use the exact option values and control names from the prompt. For introductory programming questions, use conventional course terminology: "compiled programming languages" means languages normally compiled ahead-of-time to native code, such as C, Go, and Rust. Do not count Python or JavaScript as compiled unless the question explicitly asks about bytecode, JIT, or implementation details.

For text input controls, put the answer in text_value and leave selected_values empty.
For single_choice controls, return exactly one selected_values entry and text_value null.
For multi_choice controls, return only the selected_values entries that are correct and text_value null.

OUTPUT JSON:
{"answers":[{"control_name":"...","selected_values":["..."],"text_value":null}],"explanation":"...","confidence":"medium"}`,
        },
      ],
    },
  };
}

function buildRequestPayload(context, systemPrompt) {
  const controlsText = context.controls
    .map((c) => {
      if (c.kind === "text") {
        return `- Text input control_name=${JSON.stringify(c.name)} (current: ${JSON.stringify(c.current_text || "")})`;
      }
      const options = c.options
        .map((o) => `  [value=${o.value}] ${o.label}`)
        .join("\n");
      return `- ${c.kind === "single_choice" ? "Single choice" : "Multiple choice"} control_name=${JSON.stringify(c.name)}:\n${options}`;
    })
    .join("\n");

  const userPrompt = `QUIZ: ${context.quiz_name}
QUESTION ${context.question_number || context.question_index + 1}:
${context.question_text}

CONTROLS:
${controlsText}

RULES:
- Return each answer with the exact control_name shown above
- For single_choice: pick exactly ONE option value
- For multi_choice: pick ALL correct option values
- For text: set text_value to the correct answer and selected_values to []
- Never leave empty unless truly no answer
- Prefer the standard answer expected in an introductory course over edge-case runtime/compiler interpretations

Respond with JSON only:
{"answers":[{"control_name":"...","selected_values":["..."],"text_value":null}],"explanation":"...","confidence":"high"}`;

  return {
    contents: [
      {
        role: "user",
        parts: [{ text: userPrompt }],
      },
    ],
    generationConfig: {
      temperature: 0.1,
      maxOutputTokens: 512,
      responseMimeType: "application/json",
    },
    ...systemPrompt,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseGeminiError(statusCode, data) {
  try {
    const parsed = JSON.parse(data);
    const message = parsed.error?.message || data;
    const status = parsed.error?.status ? ` ${parsed.error.status}` : "";
    return `${statusCode}${status}: ${message}`;
  } catch {
    return `${statusCode}: ${data}`;
  }
}

function isRetryableStatus(statusCode) {
  return statusCode === 408 || statusCode === 429 || statusCode >= 500;
}

function extractJsonText(text) {
  const cleaned = text.replace(/```(?:json)?\n?/g, "").replace(/```/g, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw _;
  }
}

function validateAndNormalizeResult(result, context) {
  if (!result || typeof result !== "object" || !Array.isArray(result.answers)) {
    throw new Error("Gemini response did not contain an answers array");
  }

  const controlsByName = new Map((context.controls || []).map((control) => [control.name, control]));
  const normalized = [];

  for (const answer of result.answers) {
    const controlName = String(answer?.control_name || "");
    const control = controlsByName.get(controlName);
    if (!control) {
      throw new Error(`Gemini returned unknown control_name: ${controlName || "(empty)"}`);
    }

    if (control.kind === "text") {
      const text = typeof answer.text_value === "string" ? answer.text_value.trim() : "";
      if (!text) {
        throw new Error(`Gemini returned no text_value for text control ${controlName}`);
      }
      normalized.push({
        control_name: controlName,
        selected_values: [],
        text_value: text,
      });
      continue;
    }

    const validValues = new Set((control.options || []).map((option) => String(option.value)));
    const selectedValues = Array.isArray(answer.selected_values)
      ? answer.selected_values.map((value) => String(value)).filter((value) => validValues.has(value))
      : [];

    if (control.kind === "single_choice" && selectedValues.length !== 1) {
      throw new Error(`Gemini returned ${selectedValues.length} selected values for single_choice control ${controlName}`);
    }
    if (control.kind === "multi_choice" && selectedValues.length === 0) {
      throw new Error(`Gemini returned no selected values for multi_choice control ${controlName}`);
    }

    normalized.push({
      control_name: controlName,
      selected_values: [...new Set(selectedValues)],
      text_value: null,
    });
  }

  if (normalized.length === 0) {
    throw new Error("Gemini returned no usable answers");
  }

  return {
    answers: normalized,
    explanation: typeof result.explanation === "string" ? result.explanation : "",
    confidence: ["low", "medium", "high"].includes(result.confidence) ? result.confidence : "low",
  };
}

function logSuccess(context, model, result) {
  const summary = {
    model,
    question_number: context.question_number || context.question_index + 1,
    question_text: String(context.question_text || "").slice(0, 180),
    controls: (context.controls || []).map((control) => ({
      name: control.name,
      kind: control.kind,
      options: (control.options || []).map((option) => ({
        value: option.value,
        label: String(option.label || "").slice(0, 80),
      })),
    })),
    result,
  };
  logError(`Gemini success ${JSON.stringify(summary)}`);
}

function callGeminiOnce(apiKey, model, requestBody, attempt) {
  return new Promise((resolve, reject) => {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const body = JSON.stringify(requestBody);
    let settled = false;

    const req = https.request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          "x-goog-api-key": apiKey,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          if (res.statusCode !== 200) {
            const detail = parseGeminiError(res.statusCode, data);
            logError(`Gemini API attempt ${attempt} failed ${JSON.stringify({ status: res.statusCode, headers: res.headers, body: data })}`);
            const error = new Error(`Gemini API error ${detail}`);
            error.retryable = isRetryableStatus(res.statusCode);
            if (res.headers["retry-after"]) {
              const retryAfter = Number(res.headers["retry-after"]);
              if (Number.isFinite(retryAfter)) {
                error.retryAfterMs = retryAfter * 1000;
              }
            }
            reject(error);
            return;
          }
          try {
            const parsed = JSON.parse(data);
            const text = parsed.candidates?.[0]?.content?.parts?.[0]?.text;
            if (!text) {
              reject(
                new Error(
                  "Gemini returned no content: " + JSON.stringify(parsed)
                )
              );
              return;
            }
            const result = extractJsonText(text);
            resolve(result);
          } catch (e) {
            logError(`Parse failed: ${e.message}, raw: ${data}`);
            reject(new Error(`Failed to parse Gemini response: ${e.message}\nRaw: ${data}`));
          }
        });
      }
    );

    req.setTimeout(REQUEST_TIMEOUT_MS, () => {
      if (settled) return;
      settled = true;
      req.destroy(new Error(`Gemini API request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`));
    });

    req.on("error", (e) => {
      if (settled && !e.message.includes("timed out")) return;
      settled = true;
      logError(`Request attempt ${attempt} failed: ${e.message}`);
      const error = new Error(`Gemini API request failed: ${e.message}`);
      error.retryable = true;
      reject(error);
    });
    req.write(body);
    req.end();
  });
}

async function callGeminiAPI(apiKey, model, requestBody) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      return await callGeminiOnce(apiKey, model, requestBody, attempt);
    } catch (error) {
      lastError = error;
      if (!error.retryable || attempt === MAX_ATTEMPTS) {
        break;
      }
      const delay = Math.min(error.retryAfterMs || attempt * 750, 2000);
      await sleep(delay);
    }
  }
  throw lastError;
}

async function handleFillAnswers(payload, id) {
  const context = payload?.question;
  const settings = payload?.settings || {};
  const apiKey = String(settings.gemini_api_key || payload?.api_key || "").trim();
  const model = String(
    settings.gemini_model || payload?.gemini_model || "gemini-2.5-flash-lite",
  ).trim();

  if (!apiKey) {
    send({
      type: "error",
      id,
      message: "No Gemini API key provided. Configure it through plugin settings.",
    });
    return;
  }

  if (!context) {
    send({
      type: "error",
      id,
      message: "No question context provided.",
    });
    return;
  }

  try {
    const systemPrompt = buildSystemPrompt();
    const requestBody = buildRequestPayload(context, systemPrompt);
    const geminiResult = await callGeminiAPI(apiKey, model, requestBody);
    const normalizedResult = validateAndNormalizeResult(geminiResult, context);
    logSuccess(context, model, normalizedResult);

    send({
      type: "ok",
      id,
      payload: {
        answers: normalizedResult.answers,
        explanation: normalizedResult.explanation,
        confidence: normalizedResult.confidence,
      },
    });
  } catch (error) {
    logError(`handleFillAnswers: ${error.message}`);
    send({
      type: "error",
      id,
      message: error.message,
    });
  }
}

rl.on("line", async (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch (error) {
    send({ type: "error", id: null, message: `invalid JSON: ${error.message}` });
    return;
  }

  if (message.type === "initialize") {
    send({
      type: "ok",
      id: null,
      payload: {
        protocol_version: 1,
        name: "Quiz AI Extension",
        capabilities: ["quiz_study_help", "quiz_fill_answers"],
      },
    });
    return;
  }

  if (message.type === "invoke") {
    if (message.action === "study_help") {
      send({
        type: "ok",
        id: message.id ?? null,
        payload: {
          summary:
            "Review the question text and identify the concept being tested before choosing an answer.",
          hints: [
            "Look for keywords that map to a course concept.",
            "Eliminate options that describe a different role than the one asked about.",
          ],
          confidence: "low",
          limitations: [],
          received_question: message.payload?.question?.question_text ?? "",
        },
      });
      return;
    }

    if (message.action === "fill_answers") {
      await handleFillAnswers(message.payload, message.id ?? null);
      return;
    }
  }

  send({
    type: "error",
    id: message.id ?? null,
    message: `unsupported message or action: ${message.type ?? "unknown"}`,
  });
});
