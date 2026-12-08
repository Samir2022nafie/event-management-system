import { z } from 'zod';

export const verifyTelebirrReceiptSchema = z.object({
  receiptInput: z
    .string()
    .trim()
    .min(6, 'Paste the Telebirr SMS, receipt link, or transaction ID')
    .max(2000, 'Receipt input is too long'),
});

export type VerifyTelebirrReceiptDto = z.infer<typeof verifyTelebirrReceiptSchema>;
