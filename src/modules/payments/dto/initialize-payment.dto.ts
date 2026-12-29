import { z } from 'zod';

export const initializeEventPaymentSchema = z.object({
  returnUrl: z.string().url().optional(),
  paymentMethod: z
    .enum(['telebirr', 'cbebirr', 'mpesa', 'awashbirr', 'all'])
    .optional(),
});

export type InitializeEventPaymentDto = z.infer<typeof initializeEventPaymentSchema>;
