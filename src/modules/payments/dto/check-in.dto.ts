import { z } from 'zod';

export const checkInSchema = z.object({
  qrData: z
    .string({ required_error: 'QR code data or ticket reference is required' })
    .trim()
    .min(1, 'QR code data cannot be empty')
    .max(1024, 'QR code data is too long'),
});

export type CheckInDto = z.infer<typeof checkInSchema>;
