// Sign in / sign up — a secure-terminal gate in front of the data center.
import { store } from '../store';
import { h, clear } from '../util';

export function renderAuth(root: HTMLElement, onSignedIn: () => void) {
  let mode: 'in' | 'up' = 'in';
  const err = h('div.auth-error', { role: 'alert' });
  const submit = h('button.btn.btn-primary.auth-submit', { type: 'submit' }, 'AUTHENTICATE') as HTMLButtonElement;
  const nameRow = h('label.field', h('span', 'FULL NAME'), h('input', { name: 'name', autocomplete: 'name', placeholder: 'Jordan Rivera' }));
  const form = h(
    'form.auth-form',
    {
      onsubmit: async (e: Event) => {
        e.preventDefault();
        const data = new FormData(form as HTMLFormElement);
        const email = String(data.get('email') ?? '').trim();
        const password = String(data.get('password') ?? '');
        const name = String(data.get('name') ?? '').trim();
        err.textContent = '';
        submit.disabled = true;
        submit.classList.add('busy');
        submit.textContent = mode === 'in' ? 'VERIFYING…' : 'PROVISIONING…';
        const problem = mode === 'in' ? await store.signIn(email, password) : await store.signUp(name, email, password);
        submit.disabled = false;
        submit.classList.remove('busy');
        submit.textContent = mode === 'in' ? 'AUTHENTICATE' : 'CREATE ACCOUNT';
        if (problem) {
          err.textContent = problem;
          form.classList.remove('shake');
          void form.offsetWidth;
          form.classList.add('shake');
          return;
        }
        root.classList.add('leaving');
        setTimeout(onSignedIn, 450);
      },
    },
    nameRow,
    h('label.field', h('span', 'EMAIL'), h('input', { name: 'email', type: 'email', required: true, autocomplete: 'username', placeholder: 'you@datacenter.com' })),
    h('label.field', h('span', 'PASSWORD'), h('input', { name: 'password', type: 'password', required: true, minlength: 8, autocomplete: 'current-password', placeholder: '••••••••' })),
    err,
    submit,
  );

  const tabIn = h('button.auth-tab', { type: 'button', onclick: () => setMode('in') }, 'SIGN IN');
  const tabUp = h('button.auth-tab', { type: 'button', onclick: () => setMode('up') }, 'REQUEST ACCESS');
  const hint = h('p.auth-hint');

  function setMode(m: 'in' | 'up') {
    mode = m;
    tabIn.classList.toggle('active', m === 'in');
    tabUp.classList.toggle('active', m === 'up');
    nameRow.style.display = m === 'up' ? '' : 'none';
    (nameRow.querySelector('input') as HTMLInputElement).required = m === 'up';
    submit.textContent = m === 'in' ? 'AUTHENTICATE' : 'CREATE ACCOUNT';
    (form.querySelector('input[name=password]') as HTMLInputElement).autocomplete = m === 'in' ? 'current-password' : 'new-password';
    hint.textContent =
      m === 'in'
        ? 'Authorized NorthMark personnel only. Sessions are bound to your SpacetimeDB identity.'
        : 'Technicians register with an @datacenter.com address. Roles are assigned by the administrator.';
    err.textContent = '';
  }
  setMode('in');

  clear(
    root,
    h('div.auth-bg'),
    h(
      'div.auth-card.holo',
      h('div.corner.tl'),
      h('div.corner.tr'),
      h('div.corner.bl'),
      h('div.corner.br'),
      h('div.auth-brand', h('div.brand-mark', '404'), h('div', h('div.brand-title', 'PANIC NOT FOUND'), h('div.brand-sub', 'AUTONOMOUS INCIDENT RESPONSE · NORTHMARK COMPUTE & CLOUD'))),
      h('div.auth-tabs', tabIn, tabUp),
      form,
      hint,
      h('div.auth-foot', h('span.dot.live'), ' LINK ESTABLISHED · SPACETIMEDB'),
    ),
  );
  setTimeout(() => (form.querySelector('input[name=email]') as HTMLInputElement)?.focus(), 50);
}
