import type { BackendClientError, TaskAppAction, TaskAppRefusal, TaskAppSight } from '@elevenex/shared';

/**
 * Plain words for what can go wrong in the Apps panel: what happened, on which
 * machine, and what to do next. This module only words situations. It never
 * decides what happens, so it cannot start, retry or claim anything.
 */

/** The machine that runs the apps. The person's own needs no name. */
export interface AppPlace {
  readonly machine: string;
  readonly remote: boolean;
}
export interface AppProblem {
  readonly title: string;
  readonly body: string;
  /** What the engine or helper said about it, for a disclosure. */
  readonly diagnostic?: string;
}

/** `Studio Mac` for a remote machine, otherwise `this computer`. */
export function hostName(place: AppPlace): string {
  return place.remote ? place.machine || 'the task machine' : 'this computer';
}
/** Like `hostName`, for steps that only apply to a Mac. */
export function macName(place: AppPlace): string {
  return place.remote ? place.machine || 'the task Mac' : 'this Mac';
}

/** A call that threw instead of answering is `interrupted`. */
export type Failure = BackendClientError | 'interrupted';

function diagnosed(problem: AppProblem, failure: Failure): AppProblem {
  if (typeof failure === 'string') return problem;
  const diagnostic = [failure.reason ?? failure.code, failure.status === undefined ? '' : 'HTTP ' + failure.status, failure.message];
  return { ...problem, diagnostic: diagnostic.filter(Boolean).join(' · ') };
}

/** A list or an output that could not be read. Reading changes nothing, so trying again is always safe. */
export function readProblem(failure: Failure, place: AppPlace): AppProblem {
  const host = hostName(place), code = typeof failure === 'string' ? 'transport' : failure.code;
  const problem = ((): AppProblem => {
    switch (code) {
      case 'unavailable': return { title: place.remote ? `${host} isn't connected` : 'Not connected', body: 'Reconnect, then try again.' };
      case 'stale-scope': return { title: 'The connection changed', body: 'Try again to load the current apps.' };
      case 'invalid-response': return {
        title: 'Elevenex is out of date', body: place.remote ? `Update Elevenex here and reconnect ${host}.` : 'Update Elevenex, then restart it.',
      };
      case 'http': return { title: 'Couldn\'t load this', body: 'Try again.' };
      default: return place.remote
        ? { title: `Can't reach ${host}`, body: 'Check the connection, then try again.' }
        : { title: 'Can\'t reach the engine on this computer', body: 'Make sure Elevenex is running, then try again.' };
    }
  })();
  return diagnosed(problem, failure);
}

const refusedTitle: Record<TaskAppAction | 'pop-out', string> = {
  allow: 'Not launched', again: 'Not launched', decline: 'Couldn\'t decline', stop: 'Couldn\'t stop the app',
  help: 'Nothing to open', 'pop-out': 'Couldn\'t open another window',
};

/**
 * An action that failed. If the answer was lost the engine may have acted, so
 * the words say to look instead of inviting a blind repeat.
 */
export function actionProblem(action: TaskAppAction | 'pop-out', failure: Failure, name: string, place: AppPlace): AppProblem {
  if (action === 'pop-out') return { title: refusedTitle[action], body: `${name} is still running here.` };
  const lost = failure === 'interrupted' || failure.code === 'outcome-unknown' || (failure.code === 'http' && (failure.status ?? 500) >= 500);
  if (lost) return diagnosed({
    title: 'No answer', body: action === 'help' ? `Look at ${hostName(place)}'s screen before trying again.` : 'It may have happened. This shows how it is now.',
  }, failure);
  // A refusal comes with the engine's own words for it.
  if (failure.code === 'http') return { title: refusedTitle[action], body: failure.message };
  return diagnosed({ title: `Can't reach ${hostName(place)}`, body: 'Nothing was changed. Reconnect, then try again.' }, failure);
}

export interface SightMessage extends AppProblem {
  /** Whether it helps to connect again. */
  readonly again: boolean;
}

/** What stands in place of the picture while there is none. */
export function sightMessage(sight: Exclude<TaskAppSight, 'live'> | 'lost' | 'broken', detail: string | null, name: string, place: AppPlace): SightMessage {
  const host = hostName(place), screen = place.remote ? `${host}'s screen` : 'The screen';
  switch (sight) {
    case 'starting': return { title: `Connecting to ${name}…`, body: '', again: false };
    case 'waiting': return { title: 'No window yet', body: `${name} is running. Its window appears here as soon as it opens one.`, again: false };
    case 'locked': return { title: 'Paused', body: `${screen} is locked. The picture comes back once it is unlocked.`, again: false };
    case 'ended': return { title: 'Sharing was ended', body: `Somebody at ${host} stopped sharing ${name}.`, again: true };
    case 'failed': return { title: 'Couldn\'t show the window', body: `${name} is still running.`, again: true, ...(detail ? { diagnostic: detail } : {}) };
    case 'lost': return { title: 'Connection lost', body: `${name} may still be running.`, again: true };
    case 'broken': return { title: 'The picture stopped', body: 'The video could not be shown.', again: true };
  }
}

export function refusalNotice(why: TaskAppRefusal | 'too-long', place: AppPlace): AppProblem {
  switch (why) {
    case 'unavailable': return { title: 'The app did not take this.', body: 'Its window changed or is busy. Try again.' };
    case 'permission': return { title: 'Allow Accessibility to use the app.', body: `Elevenex Agent needs it on ${macName(place)}. You can keep watching.` };
    case 'foreground': return { title: 'The app needs focus.', body: place.remote ? `Click it again, or bring it forward on ${macName(place)}.` : 'Click it again, or bring it forward.' };
    case 'window': return { title: 'Another window is in the way.', body: `Dismiss it on ${macName(place)}, then click again.` };
    case 'too-long': return { title: 'Too much text at once.', body: 'Paste it in parts.' };
  }
}
