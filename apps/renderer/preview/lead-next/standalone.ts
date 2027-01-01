import { provideZonelessChangeDetection } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { LeadNextDemoComponent } from './lead-next-demo.component';

/** The mockup by itself, for a document that opens without a server. */
(globalThis as { leadNextFit?: boolean }).leadNextFit = true;
const host = document.createElement('ex-lead-next-demo');
document.body.replaceChildren(host);
document.body.style.cssText = 'height: 100vh; overflow: hidden;';
void bootstrapApplication(LeadNextDemoComponent, { providers: [provideZonelessChangeDetection()] }).catch(console.error);
