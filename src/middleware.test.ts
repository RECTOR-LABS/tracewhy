import { afterEach, describe, expect, it, vi } from 'vitest';

import { onRequest } from './middleware';

const PARKED_BODY = { status: 'parked', reason: 'project parked — hackathon wind-down 2026-12-25' };

function context(pathname: string): object {
  return { url: new URL(`http://127.0.0.1${pathname}`) };
}

async function run(pathname: string, nextResponse: Response) {
  const next = vi.fn(async () => nextResponse);
  const result = await (onRequest as unknown as (ctx: object, next: () => Promise<Response>) => Promise<Response>)(
    context(pathname),
    next,
  );
  return { result, next };
}

const savedApiParked = process.env.API_PARKED;

afterEach(() => {
  if (savedApiParked === undefined) {
    delete process.env.API_PARKED;
  } else {
    process.env.API_PARKED = savedApiParked;
  }
  vi.restoreAllMocks();
});

describe('parked API gate (2026-12-25)', () => {
  it('returns 410 parked JSON for /api/* by default, before next()', async () => {
    delete process.env.API_PARKED;
    const { result, next } = await run('/api/scheduler/tick', new Response('handler'));
    expect(next).not.toHaveBeenCalled();
    expect(result.status).toBe(410);
    expect(result.headers.get('content-type')).toContain('application/json');
    expect(result.headers.get('content-security-policy')).toContain("default-src 'none'");
    await expect(result.json()).resolves.toEqual(PARKED_BODY);
  });

  it('gates nested /api paths too', async () => {
    delete process.env.API_PARKED;
    const { result, next } = await run('/api/telemetry/lag-refresh', new Response('handler'));
    expect(next).not.toHaveBeenCalled();
    expect(result.status).toBe(410);
  });

  it('passes page routes through to next()', async () => {
    delete process.env.API_PARKED;
    const page = new Response('<html/>');
    const { result, next } = await run('/', page);
    expect(next).toHaveBeenCalledTimes(1);
    expect(result).toBe(page);
  });

  it('passes read-only /runs/*.json artifacts through to next()', async () => {
    delete process.env.API_PARKED;
    const artifact = new Response('{}');
    const { result, next } = await run('/runs/abc.json', artifact);
    expect(next).toHaveBeenCalledTimes(1);
    expect(result).toBe(artifact);
  });

  it('API_PARKED=0 disables the gate', async () => {
    process.env.API_PARKED = '0';
    const handler = new Response('handler');
    const { result, next } = await run('/api/delivery/sweep', handler);
    expect(next).toHaveBeenCalledTimes(1);
    expect(result).toBe(handler);
  });
});
