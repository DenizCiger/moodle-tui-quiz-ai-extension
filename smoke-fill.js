#!/usr/bin/env node

const { spawnSync } = require("node:child_process");

const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "";
const message = {
  type: "invoke",
  id: "smoke-fill",
  action: "fill_answers",
  payload: {
    settings: {
      gemini_api_key: apiKey,
      gemini_model: process.env.GEMINI_MODEL || "gemini-2.5-flash-lite",
    },
    question: {
      quiz_id: 1,
      attempt_id: 1,
      quiz_name: "Smoke Test",
      question_index: 0,
      question_number: "1",
      question_text: "Which language is primarily used to style web pages?",
      controls: [
        {
          name: "q1:1_answer",
          kind: "single_choice",
          options: [
            { label: "HTML", value: "0" },
            { label: "CSS", value: "1" },
            { label: "SQL", value: "2" },
          ],
        },
      ],
    },
  },
};

const child = spawnSync(process.execPath, ["plugin.js"], {
  input: `${JSON.stringify(message)}\n`,
  encoding: "utf8",
});

if (child.stderr) {
  process.stderr.write(child.stderr);
}
process.stdout.write(child.stdout);
process.exit(child.status ?? 1);
