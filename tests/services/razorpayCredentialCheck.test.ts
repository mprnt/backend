import { RazorpayService } from '../../src/services/razorpayService';
import { AppError } from '../../src/utils/errors';

/** Razorpay's answer is simulated: the request either succeeds or fails with a status code. */
function withRequest(impl: () => Promise<unknown>) {
  return jest
    .spyOn(RazorpayService.prototype as unknown as { request: () => Promise<unknown> }, 'request')
    .mockImplementation(impl);
}

describe('verifyCredentials', () => {
  afterEach(() => jest.restoreAllMocks());

  const keys = { keyId: 'rzp_live_example', keySecret: 'secret-example' };

  it('accepts a pair Razorpay answers', async () => {
    withRequest(async () => ({ items: [] }));
    await expect(new RazorpayService(keys).verifyCredentials()).resolves.toBeUndefined();
  });

  it('refuses a pair Razorpay rejects with 401, with a clear message', async () => {
    withRequest(async () => {
      throw Object.assign(new Error('Authentication failed'), { statusCode: 401 });
    });
    const error = await new RazorpayService(keys).verifyCredentials().catch((e) => e);
    expect(error).toBeInstanceOf(AppError);
    expect(error.statusCode).toBe(400);
    expect(error.code).toBe('RAZORPAY_KEYS_REJECTED');
  });

  it('reports an unreachable Razorpay as a retryable error, not as a bad key', async () => {
    withRequest(async () => {
      throw new Error('socket hang up');
    });
    const error = await new RazorpayService(keys).verifyCredentials().catch((e) => e);
    expect(error.statusCode).toBe(503);
    expect(error.code).toBe('RAZORPAY_UNREACHABLE');
  });
});
