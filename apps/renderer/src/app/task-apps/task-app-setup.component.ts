import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import type { TaskAppProblem } from '@elevenex/shared';
import { ButtonComponent, IconButtonComponent, StatusGlyphComponent } from '../ui';
import { hostName, macName, type AppPlace } from './app-recovery';

interface SetupStep {
  readonly text: string;
  /** What the engine's machine can open for this step. */
  readonly opens?: 'Elevenex Agent setup' | 'Settings';
}
interface SetupGuide {
  readonly title: string;
  /** What was found, in one short sentence. */
  readonly why: string;
  readonly steps: readonly SetupStep[];
  /** Only a person at the machine can do it. */
  readonly inPerson?: boolean;
}

function guideFor(problem: TaskAppProblem, place: AppPlace): SetupGuide {
  const host = hostName(place), mac = macName(place);
  const update: SetupStep = { text: place.remote ? `Reconnect ${host} to update its engine.` : 'Update Elevenex, then restart it.' };
  const openAgent: SetupStep = { text: 'Open the Elevenex Agent setup window.', opens: 'Elevenex Agent setup' };
  switch (problem) {
    case 'missing-helper': return {
      title: 'Update Elevenex', why: `The engine on ${host} came without what runs apps.`, steps: [update],
    };
    case 'windows-session': return {
      title: 'Unlock the Windows desktop', why: `Nobody is signed in and unlocked on ${host}.`, inPerson: true,
      steps: [{ text: 'Sign in with the account Elevenex uses.' }, { text: 'Unlock the screen and stay signed in.' }],
    };
    case 'windows-capture': return {
      title: 'Windows can\'t show the app here', why: `${place.remote ? host : 'This computer'} has no usable graphics or video encoder. The app itself runs.`,
      steps: [
        { text: 'Check that Windows is 10 (version 1903) or later.', opens: 'Settings' },
        { text: 'Update the graphics driver. Editions with an N need the Media Feature Pack.' },
      ],
    };
    case 'macos-session': return {
      title: 'Unlock the Mac', why: `Nobody is signed in and unlocked on ${mac}.`, inPerson: true,
      steps: [{ text: 'Sign in with the account Elevenex uses, and unlock the screen.' }],
    };
    case 'macos-screen-recording': return {
      title: 'Allow Screen Recording', why: 'Elevenex Agent needs it to show app windows.', inPerson: true,
      steps: [
        openAgent, { text: 'Drag Elevenex Agent into Screen & System Audio Recording and turn it on.' },
        { text: 'If macOS asks, choose Quit & Reopen.' },
      ],
    };
    case 'macos-accessibility': return {
      title: 'Allow Accessibility', why: 'Elevenex Agent needs it to pass on your clicks and keys. You can still watch.', inPerson: true,
      steps: [openAgent, { text: 'Drag Elevenex Agent into Accessibility and turn it on.' }],
    };
    case 'macos-desktop-connection': return {
      title: 'Can\'t reach the Mac desktop', why: `Elevenex Agent has no connection to the desktop on ${mac}.`, inPerson: true,
      steps: [{ text: `Make sure ${mac} is signed in and unlocked.` }, openAgent, { text: 'If it still fails: ' + update.text }],
    };
    case 'linux-display-tools': return {
      title: 'Install display tools', why: `${place.remote ? host : 'This computer'} is missing tools for a private display.`,
      steps: [{ text: 'Install python3, xvfb, dbus and ffmpeg with the package manager.' }],
    };
  }
}

@Component({
  selector: 'ex-task-app-setup',
  imports: [ButtonComponent, IconButtonComponent, StatusGlyphComponent],
  templateUrl: './task-app-setup.component.html',
  styleUrl: './task-app-setup.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TaskAppSetupComponent {
  readonly problem = input.required<TaskAppProblem>();
  readonly machine = input.required<string>();
  /** What the machine reported about it. */
  readonly detail = input('');
  readonly remote = input(false);
  readonly busy = input(false);
  readonly feedback = input('');
  readonly helpRequested = output<void>();
  readonly copyRequested = output<string>();
  readonly place = computed<AppPlace>(() => ({ machine: this.machine(), remote: this.remote() }));
  readonly host = computed(() => hostName(this.place()));
  readonly guide = computed(() => guideFor(this.problem(), this.place()));

  openLabel(what: string): string { return this.remote() ? `Open ${what} on ${this.host()}` : `Open ${what}`; }

  copy(): void {
    const { title, why, steps } = this.guide();
    this.copyRequested.emit([`Elevenex needs setup on ${this.host()}: ${title}.`, why, ...steps.map((step, index) => `${index + 1}. ${step.text}`)].join('\n'));
  }
}
