import { z } from 'zod';

export const grantEventPassSchema = z.object({
  identifier: z
    .string()
    .trim()
    .min(1, 'Enter attendee @username, email, or phone number')
    .max(255),
  note: z.string().trim().max(200).optional(),
});

export type GrantEventPassDto = z.infer<typeof grantEventPassSchema>;
