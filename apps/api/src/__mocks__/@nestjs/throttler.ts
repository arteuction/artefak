// No-op stub for @nestjs/throttler — CJS module that breaks Jest ESM chain
import { Inject } from '@nestjs/common';

const STORAGE = 'ThrottlerStorage';
const storage = { increment: async () => ({ totalHits: 1, timeToExpire: 0, isBlocked: false, timeToBlockExpire: 0 }) };
export const InjectThrottlerStorage = () => Inject(STORAGE);

export const ThrottlerModule = {
  forRoot: () => ({ module: class ThrottlerModuleStub {}, global: true, providers: [{ provide: STORAGE, useValue: storage }], exports: [STORAGE] }),
};

export const Throttle = () => () => {};
export const SkipThrottle = () => () => {};
export const ThrottlerGuard = class {};
