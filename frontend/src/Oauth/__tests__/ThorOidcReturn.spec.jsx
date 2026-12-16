import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import config from 'config';
import { ThorOidcReturn } from '../ThorOidcReturn';

const originalApiUrl = config.apiUrl;
const originalFetch = global.fetch;

afterEach(() => {
  config.apiUrl = originalApiUrl;
  global.fetch = originalFetch;
});

test('posts the fragment token with the browser cookie and clears the URL', async () => {
  config.apiUrl = '/api';
  window.history.replaceState(null, '', '/sso/thor#state=state-1&id_token=signed-token');
  global.fetch = jest.fn(() => new Promise(() => {}));

  render(<ThorOidcReturn />);

  await waitFor(() =>
    expect(global.fetch).toHaveBeenCalledWith('/api/oauth/oidc/callback', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: 'state-1', id_token: 'signed-token' }),
    })
  );
  expect(window.location.hash).toBe('');
});

test('does not contact ToolJet without both state and an ID token', () => {
  window.history.replaceState(null, '', '/sso/thor#state=state-1');
  global.fetch = jest.fn();

  render(<ThorOidcReturn />);

  expect(screen.getByText('Sign-in could not be completed.')).toBeTruthy();
  expect(global.fetch).not.toHaveBeenCalled();
});
