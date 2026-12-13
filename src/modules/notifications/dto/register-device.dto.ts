import { z } from 'zod';

export const registerDeviceSchema = z.object({
  token: z
    .string({ required_error: 'Device push token is required' })
    .trim()
    .min(1, 'Device push token cannot be empty')
    .max(512, 'Device push token is too long'),
  platform: z.enum(['ios', 'android', 'web']).default('android').optional(),
});

export const unregisterDeviceSchema = z.object({
  token: z
    .string({ required_error: 'Device push token is required' })
    .trim()
    .min(1, 'Device push token cannot be empty'),
});

export type RegisterDeviceDto = z.infer<typeof registerDeviceSchema>;
export type UnregisterDeviceDto = z.infer<typeof unregisterDeviceSchema>;
