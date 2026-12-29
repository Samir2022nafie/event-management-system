import { z } from 'zod';

export const updateCommunityPayoutSchema = z.object({
  accountName: z
    .string()
    .trim()
    .min(2, 'Account holder name must be at least 2 characters')
    .max(150, 'Account holder name cannot exceed 150 characters'),
  bankSlug: z
    .string()
    .trim()
    .min(2, 'Select a payout bank or wallet')
    .max(60, 'Invalid bank/wallet code'),
  bankName: z.string().trim().max(120).optional(),
  accountNumber: z
    .string()
    .trim()
    .min(6, 'Account or wallet phone number must be at least 6 characters')
    .max(60, 'Account number too long'),
  platformFeePercent: z.coerce
    .number()
    .min(0, 'Platform fee cannot be negative')
    .max(50, 'Platform fee cannot exceed 50%')
    .optional()
    .default(0),
});

export type UpdateCommunityPayoutDto = z.infer<typeof updateCommunityPayoutSchema>;
