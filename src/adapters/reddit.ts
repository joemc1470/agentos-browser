/**
 * adapters/reddit.ts — Reddit adapter (public, no auth required)
 *
 * Uses old.reddit.com for reliable CSS extraction and Reddit's public JSON API
 * endpoints. Supports subreddit listings (hot, new, top) and post detail with comments.
 *
 * Endpoints:
 *   - subreddit.hot    — Hot posts from a subreddit
 *   - subreddit.new    — New posts from a subreddit
 *   - subreddit.top    — Top posts from a subreddit
 *   - post.detail      — A post and its comments
 */

import type { SiteAdapter, FieldExtractor } from './types.js';

const postFields: Record<string, string | FieldExtractor> = {
  title:    'a.title',
  url:      { selector: 'a.title', attribute: 'href' },
  score:    { selector: '.score.unvoted', transform: 'number' },
  author:   '.author',
  comments: { selector: '.comments', transform: 'number' },
  time:     { selector: 'time', attribute: 'title' },
  domain:   '.domain a',
};

const redditAdapter: SiteAdapter = {
  name: 'reddit',
  baseUrl: 'https://old.reddit.com',
  endpoints: {
    // ── Subreddit listings ────────────────────────────────────────────────

    'subreddit.hot': {
      method: 'read',
      navigate: '/r/:subreddit/hot',
      waitFor: '#siteTable .thing',
      extract: {
        selector: '#siteTable > .thing.link',
        fields: postFields,
      },
      returns: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            title:    { type: 'string' },
            url:      { type: 'string' },
            score:    { type: 'number' },
            author:   { type: 'string' },
            comments: { type: 'number' },
            time:     { type: 'string' },
            domain:   { type: 'string' },
          },
        },
      },
    },

    'subreddit.new': {
      method: 'read',
      navigate: '/r/:subreddit/new',
      waitFor: '#siteTable .thing',
      extract: {
        selector: '#siteTable > .thing.link',
        fields: postFields,
      },
    },

    'subreddit.top': {
      method: 'read',
      navigate: '/r/:subreddit/top',
      waitFor: '#siteTable .thing',
      extract: {
        selector: '#siteTable > .thing.link',
        fields: postFields,
      },
    },

    // ── Post detail with comments ─────────────────────────────────────────

    'post.detail': {
      method: 'read',
      navigate: '/r/:subreddit/comments/:id',
      waitFor: '.commentarea',
      extract: {
        selector: '.commentarea .comment',
        fields: {
          author: '.author',
          text:   '.usertext-body .md',
          score:  { selector: '.score.unvoted', transform: 'number' },
          time:   { selector: 'time', attribute: 'title' },
        },
      },
    },
  },
};

export default redditAdapter;
