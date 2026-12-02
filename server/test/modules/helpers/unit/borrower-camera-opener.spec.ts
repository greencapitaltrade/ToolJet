import { ConfigService } from '@nestjs/config';
import { ExpressAdapter, NestExpressApplication } from '@nestjs/platform-express';
import { setSecurityHeaders } from '@helpers/bootstrap.helper';
import { Request, Response } from 'express';
import * as request from 'supertest';

const origin = 'https://app.example.test';
const host = 'app.example.test';
const viewerPath = '/applications/example/documentation';
const retiredPath = '/applications/example/dealer-admission';
const header = 'Cross-Origin-Opener-Policy';

function fixture(returnUrl: string, subpath?: string) {
  const app = new ExpressAdapter();
  const config = new ConfigService({
    TOOLJET_HOST: origin,
    SUB_PATH: subpath,
    TOOLJET_DEALER_CAMERA_VIEWER_URL: origin + retiredPath,
    TOOLJET_BORROWER_ONBOARDING: JSON.stringify({
      origin,
      organizationId: '39',
      furyUrl: 'https://gateway.example.test/v2/graphql',
      lspSecret: 'fixture-private-credential',
      returnUrl,
      providerOrigins: ['https://provider.example.test'],
    }),
  });
  setSecurityHeaders(app as unknown as NestExpressApplication, config, {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  });
  app.use((_req: Request, res: Response) => res.status(200).send('viewer'));
  return request(app.getInstance());
}

/** @group platform */
describe('borrower camera viewer opener policy', () => {
  it('keeps the opener on the exact configured borrower viewer', async () => {
    const app = fixture(origin + viewerPath);
    await app.get(viewerPath).set('Host', host).expect(header, 'same-origin-allow-popups');
    await app.get(retiredPath).set('Host', host).expect(header, 'same-origin');
    await app.get(viewerPath + '/other').set('Host', host).expect(header, 'same-origin');
    await app.get(viewerPath).set('Host', 'other.example.test').expect(header, 'same-origin');
    await app.post(viewerPath).set('Host', host).expect(header, 'same-origin');
  });

  it('keeps the default policy for an unsupported mounted viewer or different origin', async () => {
    const mounted = '/tools' + viewerPath;
    await fixture(origin + mounted, '/tools/')
      .get(mounted)
      .set('Host', host)
      .expect(header, 'same-origin');
    await fixture('https://other.example.test' + viewerPath)
      .get(viewerPath)
      .set('Host', host)
      .expect(header, 'same-origin');
  });
});
