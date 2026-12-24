import { afterAll, describe, expect, test } from 'bun:test';
import { NodeSDK } from '@opentelemetry/sdk-node';
import type { RootConfig } from '../config/root.config.ts';
import { OtelService } from './tracing.ts';

const cfg = {
  app: { platform: 'nitroso', service: 'helium', module: 'pollee' },
  otel: { trace: { exporter: { use: 'none' } }, metrics: { exporter: { use: 'none' } } },
} as unknown as RootConfig;

// what the SDK's resource holds once it has started, and every attribute value it exports
const started = async (sdk: NodeSDK): Promise<Record<string, unknown>> => {
  sdk.start();
  // biome-ignore lint/suspicious/noExplicitAny: the resource is private to the SDK
  const resource = (sdk as any)._resource;
  await resource.waitForAsyncAttributes?.();
  return resource.attributes;
};

describe('telemetry resource', () => {
  const sdks: NodeSDK[] = [];
  afterAll(async () => {
    for (const s of sdks) await s.shutdown().catch(() => {});
  });

  test('the default SDK would export the command line (this is why detection is off)', async () => {
    const sdk = new NodeSDK({ serviceName: 'x' });
    sdks.push(sdk);
    const attrs = await started(sdk);
    expect(Object.keys(attrs).some(k => k.startsWith('process.command'))).toBe(true);
  });

  test('ours holds no process attribute, no command line and no arguments', async () => {
    const sdk = new OtelService(cfg).buildNodeSDK();
    sdks.push(sdk);
    const attrs = await started(sdk);
    const keys = Object.keys(attrs);
    expect(keys.filter(k => k.startsWith('process.'))).toEqual([]);
    expect(attrs['service.name']).toBe('nitroso.helium.pollee');
    // nothing in any value carries the arguments this process was started with
    const all = JSON.stringify(attrs);
    for (const arg of process.argv.slice(1)) if (arg.length > 8) expect(all).not.toContain(arg);
  });
});
