/** Human-readable language name for prompts. Unknown codes are returned unchanged. */
export function languageName(code: string): string {
  const c = code.trim().toLowerCase();
  switch (c) {
    case 'ko':
      return 'Korean (한국어)';
    case 'en':
      return 'English';
    case 'ja':
      return 'Japanese (日本語)';
    default:
      return code;
  }
}
