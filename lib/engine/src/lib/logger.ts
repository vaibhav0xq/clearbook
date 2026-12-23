/** Notes for a developer with the console open. Every problem a visitor should know about is shown on the page. */
export const logger = {
  warn(context: Record<string, unknown>, message: string): void {
    console.debug(`[clearbook] ${message}`, context);
  },
};
