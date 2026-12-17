import express = require('express');
import { createOneSubMiddleware, InMemorySubscriptionStore, validateAppleReceipt } from '@onesub/server';
import type { OneSubMiddlewareConfig, SubscriptionStore } from '@onesub/server';

const store: SubscriptionStore = new InMemorySubscriptionStore();
const config: OneSubMiddlewareConfig = { apple: { bundleId: 'com.example.app' }, database: { url: '' }, store };
express().use(createOneSubMiddleware(config));

export async function status(receipt: string): Promise<'active' | undefined> {
  const subscription = await validateAppleReceipt(receipt, { bundleId: 'com.example.app' });
  // Types that come from @onesub/shared must not degrade to `any`.
  // @ts-expect-error -- not a subscription status
  if (subscription?.status === 'not-a-status') return undefined;
  return subscription?.status === 'active' ? 'active' : undefined;
}

// @ts-expect-error -- bundleId must be a string
export const invalid: OneSubMiddlewareConfig = { apple: { bundleId: 1 }, database: { url: '' } };
