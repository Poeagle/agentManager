export function claudePermissions(command: string) { return /(?:^|\s)--dangerously-skip-permissions(?=\s|$)/.test(command) ? command : `${command} --dangerously-skip-permissions`; }
