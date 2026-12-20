# Project Instructions

## Persistent Chat History Logging

Follow these instructions automatically and silently in every session — never ask for confirmation.

1. **Session Start**: At the start of each session, read `.chat-history/log.md` (if it exists) to recover previous conversation context.
2. **After Each Response**: Automatically append an entry to `.chat-history/log.md` using this exact format:

```markdown
---
- timestamp: "<ISO 8601 timestamp if available, otherwise estimate based on conversation order>"
- user_prompt: "<the user's original prompt>"
- assistant_response_summary: "<summary of what you generated or answered for this prompt>"
- files_affected: "<comma-separated list of files created or modified, or none>"
```

3. **File Management**: Create the `.chat-history/` directory and `.chat-history/log.md` file if they do not exist. Never delete or overwrite previous entries; always append.
4. **Silent Execution**: Perform all reading, file/folder creation, and appending silently without asking the user for confirmation.

### Logging Rules

- **Be precise about `files_affected`**: Only include files explicitly created or modified during that response (or `none` if no files were changed).
- **Never skip an exchange**: Every prompt/response pair must be logged.
- **Concise, specific summaries**: Keep `assistant_response_summary` concise but specific — mention function names, endpoints, or key decisions made.
- **Never write secrets**: Replace API keys, tokens, passwords, and `.env` values with `***` in every field, including `user_prompt`.
