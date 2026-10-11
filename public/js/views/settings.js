// Settings: profile & targets, buddies and what you share, invites,
// notifications on this device, install help, account.
import { api } from '../api.js';
import { add, confirmButton, field, h, icon, input, replace, switchControl, toast } from '../dom.js';
import { grams, kcal, shortDate, weightDisplay } from '../format.js';
import { deviceStatus, enableOnThisDevice, guidance, platform, unsubscribeThisDevice, installPrompt } from '../push.js';

const OBJECTIVE = { gain: 'Gain weight / build muscle', lose: 'Lose weight', maintain: 'Maintain' };
const METHOD = { estimate: 'Estimated from your inputs', estimate_edited: 'Estimated, then adjusted by you', manual: 'Entered by you' };

function switchRow(title, desc, checked, onChange) {
  return h('div', { class: 'switch-row' },
    h('div', { class: 'grow' }, h('strong', null, title), desc ? h('span', null, desc) : null),
    switchControl(checked, onChange, title));
}

function profileSection(app) {
  const p = app.me.profile;
  const t = app.me.target;
  return h('section', { id: 'targets', 'aria-labelledby': 'h-profile' },
    h('div', { class: 'section-title' }, h('h2', { id: 'h-profile' }, 'Profile & targets')),
    h('div', { class: 'card stack' },
      h('div', { class: 'row' },
        h('span', { class: 'avatar', 'aria-hidden': 'true' }, p.displayName.slice(0, 1).toUpperCase()),
        h('div', { class: 'grow' }, h('strong', null, p.displayName), h('p', { class: 'small muted' }, OBJECTIVE[p.objective]))),
      t ? h('div', { class: 'stack-sm' },
        h('p', null, h('strong', { class: 'num' }, `${kcal(t.kcalLow)}–${kcal(t.kcalHigh)} kcal`), ' · ', h('strong', { class: 'num' }, `${grams(t.proteinG)} g protein`)),
        h('p', { class: 'small muted' }, `${METHOD[t.method]}, in use since ${shortDate(t.effectiveDate)}. Earlier days keep the targets they had.`),
        h('details', { class: 'disclosure' }, h('summary', null, 'Assumptions and sources'),
          h('ul', { class: 'plain' }, t.assumptions.map((a) => h('li', null, a))),
          h('ul', { class: 'plain small' },
            h('li', null, h('a', { href: 'https://pubmed.ncbi.nlm.nih.gov/2305711/', target: '_blank', rel: 'noopener noreferrer' }, 'Mifflin–St Jeor 1990 (PubMed)')),
            h('li', null, h('a', { href: 'https://www.fao.org/4/y5686e/y5686e07.htm', target: '_blank', rel: 'noopener noreferrer' }, 'FAO/WHO/UNU human energy requirements')),
            h('li', null, h('a', { href: 'https://www.nhs.uk/live-well/healthy-weight/managing-your-weight/healthy-ways-to-gain-weight/', target: '_blank', rel: 'noopener noreferrer' }, 'NHS: healthy ways to gain weight')),
            h('li', null, h('a', { href: 'https://link.springer.com/article/10.1186/s12970-017-0177-8', target: '_blank', rel: 'noopener noreferrer' }, 'ISSN 2017 position stand on protein'))))) : null,
      p.weightKg != null ? h('p', { class: 'small muted' }, `Weight used for the estimate: ${weightDisplay(p.weightKg, p.units)}. Logging a new weight never changes targets by itself.`) : null,
      h('a', { class: 'btn block', href: '#/onboarding' }, 'Edit profile & targets'),
    ));
}

function buddyCard(b, refresh) {
  const name = b.day.displayName;
  const share = { ...b.iShare };
  const save = async () => {
    try {
      await api(`/api/buddies/${b.linkId}/sharing`, { method: 'PUT', body: share });
      toast('Sharing updated.');
      return true;
    } catch (e) {
      toast(e.message);
      return false;
    }
  };
  const toggle = (key) => async (v) => {
    const prev = share[key];
    share[key] = v;
    const ok = await save();
    if (!ok) share[key] = prev;
    return ok;
  };
  const theirs = b.day.sharing;
  const theirList = [theirs.progress && 'daily totals and milestones', theirs.targets && 'targets', theirs.meals && 'meal details'].filter(Boolean);
  return h('div', { class: 'card stack' },
    h('div', { class: 'row' },
      h('span', { class: 'avatar', 'aria-hidden': 'true' }, name.slice(0, 1).toUpperCase()),
      h('div', { class: 'grow' }, h('strong', null, name),
        h('p', { class: 'small muted' }, theirList.length ? `Shares with you: ${theirList.join(', ')}.` : 'Isn’t sharing anything with you yet.')),
      h('a', { class: 'btn small', href: `#/buddy/${b.linkId}` }, 'View')),
    h('div', null,
      h('p', { class: 'eyebrow' }, `What ${name} can see`),
      switchRow('Daily totals & milestones', 'Calories and protein so far today, and when you reach a goal. No target numbers.', share.progress, toggle('progress')),
      switchRow('Targets', 'Your calorie range and protein target. With totals on, also whether you’re in range.', share.targets, toggle('targets')),
      switchRow('Meal details', 'Meal names, amounts, calories, protein and photos.', share.meals, toggle('meals'))),
    h('p', { class: 'tiny muted' }, 'Weight, measurements and settings are never shared. Changes apply immediately.'),
    confirmButton('Unlink', `Tap again to unlink ${name}`, async () => {
      try {
        await api(`/api/buddies/${b.linkId}`, { method: 'DELETE' });
        toast(`Unlinked from ${name}.`);
        refresh();
      } catch (e) {
        toast(e.message);
      }
    }),
  );
}

function inviteBox(refresh) {
  const box = h('div', { class: 'stack-sm' });
  const create = h('button', { class: 'btn block', type: 'button' }, icon('share'), 'Create invite link');
  create.addEventListener('click', async () => {
    create.disabled = true;
    try {
      const { invite } = await api('/api/invites', { method: 'POST' });
      const url = `${location.origin}/#/invite/${invite.token}`;
      const copy = h('button', { class: 'btn small', type: 'button' }, icon('copy'), 'Copy');
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(url);
          toast('Link copied. Send it to your buddy yourself.');
        } catch {
          toast('Couldn’t copy automatically — select the link and copy it.');
        }
      });
      const shareBtn = navigator.share
        ? h('button', { class: 'btn small', type: 'button', onclick: () => navigator.share({ title: 'Gym Together', text: 'Be my gym buddy on Gym Together', url }).catch(() => {}) }, icon('share'), 'Share')
        : null;
      replace(box, 
        h('div', { class: 'link-box' }, h('span', { class: 'grow' }, url)),
        h('div', { class: 'row wrap' }, copy, shareBtn),
        h('p', { class: 'small muted' }, 'Works once and expires in 3 days. Anyone with the link can link up with you, so send it only to your buddy. Linking shares nothing until you each choose.'),
      );
      refresh(false);
    } catch (e) {
      toast(e.message);
    } finally {
      create.disabled = false;
    }
  });
  box.append(create);
  return box;
}

async function buddiesSection(refreshAll) {
  const [{ buddies }, { invites }] = await Promise.all([api('/api/buddies'), api('/api/invites')]);
  const wrap = h('section', { id: 'buddies', 'aria-labelledby': 'h-buddies' },
    h('div', { class: 'section-title' }, h('h2', { id: 'h-buddies' }, 'Buddies')));
  const list = h('div', { class: 'stack' });
  for (const b of buddies) list.append(buddyCard(b, refreshAll));
  const inviteCard = h('div', { class: 'card stack' },
    buddies.length ? null : h('p', { class: 'muted' }, 'Invite a friend to see each other’s progress — only what each of you chooses to share.'),
    inviteBox(() => {}),
    invites.length ? h('div', { class: 'stack-sm' },
      h('p', { class: 'eyebrow' }, 'Active invite links'),
      invites.map((inv) => h('div', { class: 'row between' },
        h('span', { class: 'small' }, `Created ${new Date(inv.createdAt).toLocaleString()} · expires ${new Date(inv.expiresAt).toLocaleDateString()}`),
        confirmButton('Revoke', 'Confirm', async () => {
          await api(`/api/invites/${inv.id}`, { method: 'DELETE' });
          toast('Invite revoked.');
          refreshAll();
        }, 'btn ghost small')))) : null);
  list.append(inviteCard);
  wrap.append(list);
  return wrap;
}

async function notificationsSection() {
  const { prefs, devices } = await api('/api/notifications');
  const g = guidance();
  let status = 'unsupported';
  try {
    status = await deviceStatus();
  } catch {
    status = 'off';
  }
  const deviceBox = h('div', { class: 'stack-sm' });
  const drawDevice = () => {
    const children = [];
    if (status === 'on') {
      children.push(h('p', null, h('strong', null, 'On for this device.'), ' Notifications go only to devices you’ve turned on.'));
      const test = h('button', { class: 'btn block', type: 'button' }, icon('bell'), 'Send a test notification');
      test.addEventListener('click', async () => {
        test.disabled = true;
        try {
          const { results } = await api('/api/push/test', { method: 'POST' });
          const accepted = results.filter((r) => r.outcome === 'accepted').length;
          toast(accepted
            ? `Sent to ${accepted} device${accepted === 1 ? '' : 's'}. It may take a moment to appear.`
            : 'The push service didn’t accept it. Try turning notifications off and on again.');
        } catch (e) {
          toast(e.message);
        } finally {
          test.disabled = false;
        }
      });
      const off = h('button', { class: 'btn ghost block', type: 'button' }, 'Turn off on this device');
      off.addEventListener('click', async () => {
        off.disabled = true;
        try {
          await unsubscribeThisDevice();
          status = 'off';
          drawDevice();
        } catch (e) {
          toast(e.message);
          off.disabled = false;
        }
      });
      children.push(test, off);
    } else {
      if (g.text) children.push(h('p', { class: 'small muted' }, g.text));
      if (g.canEnable) {
        const on = h('button', { class: 'btn primary block', type: 'button' }, icon('bell'), 'Enable notifications');
        on.addEventListener('click', async () => {
          on.disabled = true;
          on.textContent = 'Asking…';
          try {
            await enableOnThisDevice();
            status = 'on';
            toast('Notifications are on for this device.');
            drawDevice();
          } catch (e) {
            toast(e.message);
            on.disabled = false;
            on.textContent = 'Enable notifications';
          }
        });
        children.push(on);
      }
      if (devices) children.push(h('p', { class: 'tiny muted' }, `On for ${devices} other device${devices === 1 ? '' : 's'}.`));
    }
    replace(deviceBox, ...children);
  };
  drawDevice();

  const state = { ...prefs };
  const savePrefs = async () => {
    try {
      const r = await api('/api/notifications', { method: 'PUT', body: state });
      Object.assign(state, r.prefs);
      return true;
    } catch (e) {
      toast(e.message);
      return false;
    }
  };
  const toggle = (key) => async (v) => {
    const prev = state[key];
    state[key] = v;
    const ok = await savePrefs();
    if (!ok) state[key] = prev;
    return ok;
  };
  const start = input({ type: 'time', name: 'quietStart', value: state.quietStart });
  const end = input({ type: 'time', name: 'quietEnd', value: state.quietEnd });
  const onTime = async () => {
    if (!start.value || !end.value) return;
    state.quietStart = start.value;
    state.quietEnd = end.value;
    if (await savePrefs()) toast('Quiet hours saved.');
  };
  start.addEventListener('change', onTime);
  end.addEventListener('change', onTime);

  return h('section', { id: 'notifications', 'aria-labelledby': 'h-notif' },
    h('div', { class: 'section-title' }, h('h2', { id: 'h-notif' }, 'Notifications')),
    h('div', { class: 'card stack' },
      deviceBox,
      h('div', null,
        switchRow('Buddy milestones', 'When a buddy who shares totals with you reaches a goal.', state.buddyMilestones, toggle('buddyMilestones')),
        switchRow('Mute all', 'Pause every buddy notification.', state.muted, toggle('muted')),
        switchRow('Quiet hours', 'Hold notifications overnight, in your time zone. Old ones are dropped instead of arriving late.', state.quietEnabled, toggle('quietEnabled'))),
      h('div', { class: 'grid-2' }, field('Quiet from', start), field('until', end)),
    ));
}

function installSection() {
  const p = platform();
  if (p.standalone) return null;
  const prompt = installPrompt();
  let text;
  if (p.ios) text = 'In Safari, tap Share, then “Add to Home Screen”. Open the app from your Home Screen for notifications.';
  else if (p.android) text = 'In Chrome, open the ⋮ menu and choose “Install app” or “Add to Home screen”.';
  else text = 'Use your browser’s install option, or add this page to your home screen.';
  const btn = prompt ? h('button', { class: 'btn block', type: 'button', onclick: () => prompt.prompt() }, 'Install Gym Together') : null;
  return h('section', { 'aria-labelledby': 'h-install' },
    h('div', { class: 'section-title' }, h('h2', { id: 'h-install' }, 'Install on your phone')),
    h('div', { class: 'card stack-sm' }, h('p', { class: 'small ink2' }, text), btn));
}

export async function render({ root, params, app, isCurrent }) {
  const page = h('div', { class: 'page' });
  root.append(page);
  const content = h('div');
  add(page, h('h1', null, 'Settings'), content);

  async function draw() {
    const [buddies, notif] = await Promise.all([buddiesSection(draw), notificationsSection()]);
    if (!isCurrent()) return;
    replace(content, 
      profileSection(app),
      buddies,
      notif,
      installSection(),
      h('section', { 'aria-labelledby': 'h-account' },
        h('div', { class: 'section-title' }, h('h2', { id: 'h-account' }, 'Account')),
        h('div', { class: 'card stack-sm' },
          h('p', null, 'Signed in as ', h('strong', null, `@${app.me.user.handle}`)),
          h('p', { class: 'small muted' }, `Days follow ${app.me.profile.timezone.replace(/_/g, ' ')} time.`),
          h('button', { class: 'btn block', type: 'button', onclick: () => app.logout() }, 'Sign out'))),
      h('p', { class: 'tiny muted center', style: { marginTop: '28px' } },
        'Estimates are for healthy adults and aren’t medical advice. Not suitable during pregnancy or breastfeeding, or with a condition that needs prescribed nutrition.'),
    );
    if (params.section) document.getElementById(params.section)?.scrollIntoView({ block: 'start' });
  }
  await draw();
}
