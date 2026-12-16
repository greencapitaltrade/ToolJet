import React, { useEffect, useState } from 'react';
import config from 'config';

export function ThorOidcReturn() {
  const [error, setError] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.hash.slice(1));
    window.history.replaceState(null, '', window.location.pathname);
    const state = params.get('state');
    const idToken = params.get('id_token');
    if (!state || !idToken || params.get('error')) {
      setError(true);
      return;
    }

    fetch(`${config.apiUrl}/oauth/oidc/callback`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state, id_token: idToken }),
    })
      .then(async (response) => {
        if (!response.ok) throw new Error('OIDC sign-in failed');
        return response.json();
      })
      .then(({ redirectTo }) => window.location.replace(redirectTo))
      .catch(() => setError(true));
  }, []);

  return <p>{error ? 'Sign-in could not be completed.' : 'Signing in…'}</p>;
}
