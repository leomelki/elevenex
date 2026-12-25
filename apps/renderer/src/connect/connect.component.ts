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
    location.search.includes("error=login")
      ? "Sign-in was interrupted. Try again."
      : "",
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
  async run(operation: () => Promise<void>) {
    if (this.busy()) return;
    this.busy.set(true);
    this.issue.set("");
    try {
      await operation();
    } catch (error) {
      this.issue.set(error instanceof Error ? error.message : "Try again.");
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
    void this.run(async () => {
      await this.account.change("remove", machine.id);
      this.removing.set(null);
    });
  }
  logout() {
    void this.run(async () => {
      await this.account.change("logout");
      this.selected.set(null);
      this.removing.set(null);
    });
  }
}
