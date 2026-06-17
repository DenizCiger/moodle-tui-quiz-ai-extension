# Quiz AI Extension

Moodle TUI plugin that auto-fills quiz answers using Google Gemini.

## Features

- **AI Fill Answer** (F6): Auto-selects or fills the current question's answer using Gemini.
- **AI Study Help**: Provides hints and explanations (original scaffold retained).

## Setup

1. Get a Gemini API key from https://aistudio.google.com/apikey
2. Clone this repository locally
3. In moodle-tui, open Settings (`?`) and install this plugin from its local folder
4. Configure the Gemini API key and model in the plugin config pane
5. Open a quiz attempt, navigate to a question, and press F6

During development, moodle-tui links the installed plugin to this source folder, so
changes here are picked up after reloading plugins.

## Smoke Test

```sh
set GEMINI_API_KEY=your-key
node smoke-fill.js
```

On PowerShell:

```powershell
$env:GEMINI_API_KEY = "your-key"
node smoke-fill.js
```

## Gemini `fill_answers` Input Schema

Sent as the `payload` of an `invoke` message with action `fill_answers`:

```json
{
  "question": {
    "quiz_id": 1,
    "attempt_id": 4,
    "quiz_name": "Quiz 1",
    "question_index": 0,
    "question_number": "1",
    "question_text": "Which stylesheet language?",
    "controls": [
      {
        "kind": "single_choice",
        "options": [
          { "label": "HTML", "value": "0" },
          { "label": "CSS", "value": "1" }
        ]
      }
    ]
  },
  "settings": {
    "gemini_api_key": "your-gemini-key",
    "gemini_model": "gemini-2.5-flash-lite"
  }
}
```

## Response Schema

```json
{
  "answers": [
    {
      "control_name": "q1:1_answer",
      "selected_values": ["1"],
      "text_value": null
    }
  ],
  "explanation": "CSS is the correct answer for styling web pages.",
  "confidence": "high"
}
```
