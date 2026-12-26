import {
  Component,
  ChangeDetectionStrategy,
  inject,
  linkedSignal,
  signal,
} from "@angular/core";
import { ButtonComponent, IconComponent } from "../app/ui";
import { ThemeService } from "../app/shell/theme.service";
import { Account, type Machine } from "./account";
import { Link } from "./link";
import { WorkspaceComponent } from "./workspace.component";

@Component({
  selector: "ex-root",
  imports: [ButtonComponent, IconComponent, WorkspaceComponent],
  providers: [Account],
  templateUrl: "./connect.component.html",
  styleUrl: "./connect.component.css",
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ConnectComponent {
  readonly theme = inject(ThemeService);
  readonly account = inject(Account);
  readonly busy = signal(false);
  readonly issue = signal(
    location.search.includes("error=login") ? "Sign-in failed. Try again." : "",
  );
  readonly removing = signal<Machine | null>(null);
  readonly selected = linkedSignal<
    readonly Machine[],
    { machine: Machine; link: Link } | null
  >({
    source: () => this.account.directory()?.machines ?? [],
    computation: (machines, previous) =>
      previous?.value &&
      machines.some((m) => m.id === previous.value?.machine.id)
        ? previous.value
        : null,
  });
  readonly providers = ["Google", "GitHub"];
  async run(failure: string, operation: () => Promise<void>) {
    if (this.busy()) return;
    this.busy.set(true);
    this.issue.set("");
    try {
      await operation();
    } catch {
      this.issue.set(failure);
    } finally {
      this.busy.set(false);
    }
  }
  open(machine: Machine) {
    this.issue.set("");
    this.selected.set({
      machine,
      link: new Link(machine.id, (id, signal) =>
        this.account.authorize(id, signal),
      ),
    });
  }
  remove(machine: Machine) {
    void this.run("Couldn’t remove this machine. Try again.", async () => {
      await this.account.change("remove", machine.id);
      this.removing.set(null);
    });
  }
  logout() {
    void this.run("Couldn’t sign out. Try again.", async () => {
      await this.account.change("logout");
      this.selected.set(null);
      this.removing.set(null);
    });
  }
}
