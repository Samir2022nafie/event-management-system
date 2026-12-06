import { Logger } from '@nestjs/common';

export function logDevSmsFallback(
  logger: Logger,
  intendedRecipient: string,
  message: string,
  reason: string,
): void {
  const truncatedReason = reason.slice(0, 29).padEnd(29);
  const lines = [
    '╔═══════════════════════════════════════════════════════════════╗',
    `║ 📱 [DEV SMS CONSOLE FALLBACK] (${truncatedReason}) ║`,
    `║ INTENDED TO: ${intendedRecipient.padEnd(48)} ║`,
    `║ MESSAGE:     ${message.slice(0, 48).padEnd(48)} ║`,
  ];
  for (let i = 48; i < message.length; i += 48) {
    lines.push(`║              ${message.slice(i, i + 48).padEnd(48)} ║`);
  }
  lines.push('╚═══════════════════════════════════════════════════════════════╝');
  logger.warn(`\n${lines.join('\n')}`);
}

export function cleanEnvValue(value: string | undefined): string {
  return (value || '').replace(/^["']|["']$/g, '').trim();
}
