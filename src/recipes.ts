import type { ExtractedContent, Link, Section } from './types.js';
import { estimateTokens } from './budgeter.js';

interface RecipeResult {
  applied: boolean;
  name?: string;
  warnings: string[];
  markdown?: string;
}

function isGithubChangelog(url: string): boolean {
  try {
    const u = new URL(url);
    return u.hostname === 'github.blog' && u.pathname.startsWith('/changelog/');
  } catch {
    return false;
  }
}

function isChangelogEntry(link: Link): boolean {
  try {
    const u = new URL(link.url);
    return (
      u.hostname === 'github.blog' &&
      /^\/changelog\/20\d{2}-\d{2}-\d{2}-/.test(u.pathname)
    );
  } catch {
    return false;
  }
}

function isRedditListing(url: string): boolean {
  try {
    const u = new URL(url);
    return (
      (u.hostname === 'www.reddit.com' || u.hostname === 'reddit.com') &&
      /^\/r\/[^/]+\/?$/.test(u.pathname)
    );
  } catch {
    return false;
  }
}

function isRedditPost(link: Link): boolean {
  try {
    const u = new URL(link.url);
    return (
      (u.hostname === 'www.reddit.com' || u.hostname === 'reddit.com') &&
      /^\/r\/[^/]+\/comments\/[^/]+\/[^/]+\/?$/.test(u.pathname)
    );
  } catch {
    return false;
  }
}

function parseSections(markdown: string): Section[] {
  const lines = markdown.split('\n');
  const sections: Section[] = [];
  let current = { level: 0, heading: '', lines: [] as string[] };

  const flush = () => {
    const content = current.lines.join('\n').trim();
    if (content || current.heading) {
      sections.push({
        level: current.level,
        heading: current.heading,
        content,
        tokenEstimate: estimateTokens(content),
      });
    }
  };

  for (const line of lines) {
    const heading = line.match(/^(#{1,6})\s+(.+)/);
    if (heading) {
      flush();
      current = { level: heading[1].length, heading: heading[2].trim(), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  flush();
  return sections;
}

function githubChangelogRecipe(content: ExtractedContent): RecipeResult {
  const newsletterOnly =
    /subscribe to our developer newsletter/i.test(content.markdown) &&
    content.tokenEstimate < 250;

  if (!newsletterOnly) {
    return { applied: false, warnings: [] };
  }

  const entries = content.links.filter(isChangelogEntry).slice(0, 40);
  if (entries.length < 3) {
    return {
      applied: false,
      warnings: ['github_changelog_recipe_not_enough_entry_links'],
    };
  }

  const lines = [
    '# GitHub Changelog',
    '',
    'Readability selected newsletter boilerplate, so AgentOS Browser rebuilt the page from changelog entry links.',
    '',
    ...entries.map((link) => '- [' + link.text + '](' + link.url + ')'),
  ];

  return {
    applied: true,
    name: 'github_changelog_links',
    warnings: ['readability_selected_newsletter_boilerplate', 'rebuilt_from_changelog_links'],
    markdown: lines.join('\n'),
  };
}

function redditListingRecipe(content: ExtractedContent): RecipeResult {
  if (!isRedditListing(content.url)) {
    return { applied: false, warnings: [] };
  }

  const seen = new Set<string>();
  const posts = content.links
    .filter(isRedditPost)
    .filter((link) => {
      if (seen.has(link.url)) return false;
      seen.add(link.url);
      return true;
    })
    .slice(0, 40);

  if (posts.length < 3) {
    return {
      applied: false,
      warnings: ['reddit_listing_recipe_not_enough_post_links'],
    };
  }

  const subreddit = (() => {
    try {
      return new URL(content.url).pathname.split('/').filter(Boolean).slice(0, 2).join('/');
    } catch {
      return content.title || 'reddit';
    }
  })();

  const lines = [
    '# Reddit listing: ' + subreddit,
    '',
    'AgentOS Browser rebuilt this subreddit listing from post links to prioritize feed items over sidebar/rules boilerplate.',
    '',
    ...posts.map((link) => '- [' + link.text.replace(/\s+/g, ' ').trim() + '](' + link.url + ')'),
  ];

  return {
    applied: true,
    name: 'reddit_listing_posts',
    warnings: ['rebuilt_from_reddit_post_links'],
    markdown: lines.join('\n'),
  };
}

export function applyDomainRecipe(content: ExtractedContent): ExtractedContent {
  const warnings = [...(content.recipeWarnings ?? [])];
  let result: RecipeResult = { applied: false, warnings: [] };

  if (isGithubChangelog(content.url)) {
    result = githubChangelogRecipe(content);
  }
  if (!result.applied && isRedditListing(content.url)) {
    result = redditListingRecipe(content);
  }

  warnings.push(...result.warnings);
  if (!result.applied || !result.markdown) {
    return {
      ...content,
      recipeWarnings: warnings,
    };
  }

  const markdown = result.markdown.trim();
  return {
    ...content,
    markdown,
    sections: parseSections(markdown),
    tokenEstimate: estimateTokens(markdown),
    recipe: result.name,
    recipeWarnings: warnings,
  };
}
