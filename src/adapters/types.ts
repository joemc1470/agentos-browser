/**
 * adapter/types.ts — Type definitions for the Site Adapter system.
 *
 * Adapters define how to interact with specific websites as if they were APIs:
 * navigate to a URL, wait for content, extract structured data, fill forms,
 * and submit actions.
 */

export interface FieldExtractor {
  /** CSS selector relative to the row/item element */
  selector: string;
  /**
   * Which attribute to read.
   * - 'textContent' (default) — visible text
   * - 'href', 'src', 'value', 'data-*', etc.
   */
  attribute?: string;
  /** Optional transform applied after extraction */
  transform?: 'number' | 'date' | 'trim' | 'currency';
}

export interface ExtractRule {
  /** CSS selector that matches each row/item (e.g. '.athing') */
  selector: string;
  /**
   * Map of field name → how to extract it from each matched element.
   * - string shorthand: treated as a CSS sub-selector; uses textContent
   * - FieldExtractor: full control over selector, attribute, and transform
   */
  fields: Record<string, string | FieldExtractor>;
}

export interface LoginStep {
  /**
   * Fields to fill before clicking.
   * Key = CSS selector, value = content to type.
   * Use `{{env.VAR_NAME}}` to inject environment variables at runtime.
   */
  fill?: Record<string, string>;
  /** CSS selector of the element to click */
  click?: string;
  /** CSS selector to wait for after the click before proceeding */
  waitFor?: string;
  /** Optional delay in ms after this step */
  delay?: number;
}

export interface LoginFlow {
  /** URL to navigate to before starting the login sequence */
  url: string;
  /** Ordered sequence of steps to authenticate */
  steps: LoginStep[];
  /** CSS selector that indicates the login succeeded */
  successIndicator?: string;
}

export interface Endpoint {
  /** Whether this endpoint reads data, writes/modifies, or performs an action */
  method: 'read' | 'write' | 'action';
  /**
   * URL path (relative to adapter's baseUrl) or full URL.
   * Supports named params: '/user/:id/posts'
   */
  navigate: string;
  /** CSS selector to wait for before extracting — ensures content is loaded */
  waitFor?: string;
  /** How to pull structured data from the page */
  extract?: ExtractRule;
  /**
   * For 'write' endpoints: form fields to fill.
   * Key = field name (from params), value = CSS selector of the input.
   */
  fill?: Record<string, string>;
  /** CSS selector of the submit button (for write/action endpoints) */
  submit?: string;
  /** JSON schema hint describing what this endpoint returns */
  returns?: unknown;
}

export interface SiteAdapter {
  /** Unique identifier for this adapter (e.g. 'hackernews') */
  name: string;
  /** Root URL of the site (e.g. 'https://news.ycombinator.com') */
  baseUrl: string;
  /** Optional authentication flow to run before calling endpoints */
  loginFlow?: LoginFlow;
  /**
   * Named endpoints available on this site.
   * Key format: 'resource.action' (e.g. 'stories.top', 'user.profile')
   */
  endpoints: Record<string, Endpoint>;
}

export interface APIResponse {
  /** Whether the call succeeded */
  ok: boolean;
  /** The extracted/returned data */
  data: unknown;
  /** How the data was obtained */
  source: 'adapter' | 'llm-extraction';
  /** Time taken in milliseconds */
  timing: number;
  /** Actual URL that was navigated to */
  url: string;
  /** Whether the result came from cache */
  cached?: boolean;
  /** Error message if ok=false */
  error?: string;
}
