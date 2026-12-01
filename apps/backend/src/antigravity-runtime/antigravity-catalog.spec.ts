import { findBinaryAsync } from '../config/system-paths.js';
import { AntigravityCatalog } from './antigravity-catalog.js';

jest.mock('../config/system-paths.js', () => ({ findBinaryAsync: jest.fn() }));

describe('Antigravity catalog', () => {
  it('keeps observed choices during discovery failures and backs off repeated probes', async () => {
    const catalog = new AntigravityCatalog();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(100_000);
    jest.mocked(findBinaryAsync).mockResolvedValue(null);
    const options = {
      model: {
        configId: 'model',
        current: 'pro',
        values: [{ id: 'pro', displayName: 'Pro', description: '' }],
      },
    };
    try {
      catalog.observe(options);
      clock.mockReturnValue(400_001);
      expect(catalog.current()?.options).toEqual(options);
      const [first, concurrent] = await Promise.all([catalog.load(false), catalog.load(false)]);
      expect(first).toMatchObject({ options, unavailableReason: expect.any(String) });
      expect(concurrent).toEqual(first);
      expect(findBinaryAsync).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(410_002);
      await catalog.load(false);
      clock.mockReturnValue(420_003);
      expect(await catalog.load(false)).toEqual(first);
      expect(findBinaryAsync).toHaveBeenCalledTimes(2);
      await catalog.load(true);
      expect(findBinaryAsync).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
      await catalog.close();
    }
  });
});
