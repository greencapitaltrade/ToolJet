jest.mock('@/_services', () => ({
  authenticationService: { currentSessionValue: { current_user: null } },
  appsService: {},
  organizationService: {},
}));
jest.mock('@/_helpers/utils', () => ({ safelyParseJSON: JSON.parse }));
jest.mock('@/_helpers/routes', () => ({
  getPathname: jest.fn(),
  getSubpath: () => '',
  redirectToErrorPage: jest.fn(),
}));
jest.mock('@/_helpers/environmentAccess', () => ({
  getEnvironmentAccessFromPermissions: jest.fn(),
  getSafeEnvironment: jest.fn(),
}));

const { authenticationService } = require('@/_services');
const { getPathname, redirectToErrorPage } = require('@/_helpers/routes');
const { handleError } = require('../handleAppAccess');

describe('signed-out app viewer redirect', () => {
  beforeEach(() => {
    authenticationService.currentSessionValue = { current_user: null };
    redirectToErrorPage.mockClear();
    delete window.location;
    window.location = { search: '', href: '' };
  });

  const rejectViewer = () =>
    handleError('viewer', { data: { statusCode: 401, message: '{}' } }, '/apps/sample', undefined, 'sample');

  test('preserves referral query values through the app login', () => {
    getPathname.mockReturnValue('/applications/sample');
    window.location.search = '?onboarding=sample%2Bpart&person_kyc=another%26part';

    rejectViewer();

    const url = new URL(window.location, 'http://localhost');
    expect(url.pathname).toBe('/applications/sample/login');
    expect(url.searchParams.get('redirectTo')).toBe(
      '/applications/sample?onboarding=sample%2Bpart&person_kyc=another%26part',
    );
  });

  test('preserves a released app page and its query', () => {
    getPathname.mockReturnValue('/applications/sample/details');
    window.location.search = '?custom=a%2Bb';

    rejectViewer();

    const url = new URL(window.location, 'http://localhost');
    expect(url.searchParams.get('redirectTo')).toBe(
      '/applications/sample/details?custom=a%2Bb',
    );
  });

  test('keeps the queryless app login short', () => {
    getPathname.mockReturnValue('/applications/sample');
    rejectViewer();
    expect(window.location).toBe('/applications/sample/login');
  });

  test('does not send an existing session back to login', () => {
    authenticationService.currentSessionValue = { current_user: { id: 'user-1' } };
    rejectViewer();
    expect(window.location.href).toBe('');
    expect(redirectToErrorPage).toHaveBeenCalled();
  });
});
