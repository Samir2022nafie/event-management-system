import { z } from 'zod';
import { uuidSchema } from '@/core/utils/zod-utils';

export const createEventSchema = z
  .object({
    title: z
      .string({ required_error: 'Title is required' })
      .trim()
      .min(1, 'Title cannot be empty')
      .max(150, 'Title cannot exceed 150 characters'),
    description: z
      .string()
      .trim()
      .max(3000, 'Description cannot exceed 3000 characters')
      .optional()
      .nullable(),
    coverImageUrl: z.string().optional().nullable().or(z.literal('')),
    startsAt: z
      .union([z.string(), z.date()])
      .refine((val) => !isNaN(new Date(val).getTime()), { message: 'Invalid start date' })
      .transform((val) => new Date(val).toISOString()),
    endsAt: z
      .union([z.string(), z.date()])
      .optional()
      .nullable()
      .refine((val) => !val || !isNaN(new Date(val).getTime()), { message: 'Invalid end date' })
      .transform((val) => (val && String(val).trim() ? new Date(val).toISOString() : null))
      .optional(),
    visibility: z.enum(['public', 'community', 'subcommunity']).default('public').optional(),
    maxParticipants: z.coerce.number().int().min(1, 'maxParticipants must be at least 1').optional().nullable(),
    price: z.preprocess(
      (val) => {
        if (val === '' || val === null || val === undefined) return null;
        const num = Number(val);
        if (Number.isNaN(num)) return val;
        return num === 0 ? null : num;
      },
      z
        .number({ invalid_type_error: 'Price must be a valid number' })
        .positive('Price must be greater than 0 for paid events')
        .max(1000000, 'Price exceeds maximum allowed ticket amount')
        .nullable()
        .optional(),
    ),
    currency: z.preprocess(
      (val) => (typeof val === 'string' && val.trim() ? val.trim().toUpperCase() : undefined),
      z.enum(['ETB', 'USD']).optional().nullable(),
    ),
    locationId: uuidSchema.optional().nullable(),
    location: z.string().trim().max(255).optional().nullable(),
    locationName: z.string().trim().max(255).optional().nullable(),
    latitude: z.number().min(-90).max(90).optional().nullable(),
    longitude: z.number().min(-180).max(180).optional().nullable(),
    subcommunityId: uuidSchema.optional().nullable(),
  })
  .refine(
    (data) => {
      // Reject Null Island (0,0) in ocean
      if (typeof data.latitude === 'number' && typeof data.longitude === 'number') {
        if (Math.abs(data.latitude) < 0.0001 && Math.abs(data.longitude) < 0.0001) {
          return false;
        }
      }
      return true;
    },
    {
      message: 'Location cannot be set in the ocean',
      path: ['latitude'],
    },
  )
  .refine(
    (data) => {
      if (data.endsAt && new Date(data.endsAt) <= new Date(data.startsAt)) {
        return false;
      }
      return true;
    },
    {
      message: 'endsAt must be chronologically after startsAt',
      path: ['endsAt'],
    },
  );

export type CreateEventDto = z.infer<typeof createEventSchema>;
