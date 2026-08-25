/**
 * adapters/hackernews.ts — Hacker News adapter (public, no auth required)
 *
 * Demonstrates the adapter system with a real-world, publicly accessible site.
 */

import type { SiteAdapter, FieldExtractor } from './types.js';

const extractStoryFields: Record<string, string | FieldExtractor> = {
  rank:     { selector: '.rank', transform: 'number' },
  title:    '.titleline > a',
  url:      { selector: '.titleline > a', attribute: 'href' },
  score:    { selector: '+ tr .score', transform: 'number' },
  author:   '+ tr .hnuser',
  comments: { selector: '+ tr a:last-child', transform: 'number' },
  time:     '+ tr .age',
};

const hackernewsAdapter: SiteAdapter = {
  name: 'hackernews',
  baseUrl: 'https://news.ycombinator.com',
  endpoints: {
    // ── Story listings ──────────────────────────────────────────────────────
    'stories.top': {
      method: 'read',
      navigate: '/',
      waitFor: '.athing',
      extract: {
        selector: '.athing',
        fields: extractStoryFields,
      },
      returns: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            rank:     { type: 'number' },
            title:    { type: 'string' },
            url:      { type: 'string' },
            score:    { type: 'number' },
            author:   { type: 'string' },
            comments: { type: 'number' },
            time:     { type: 'string' },
          },
        },
      },
    },

    'stories.newest': {
      method: 'read',
      navigate: '/newest',
      waitFor: '.athing',
      extract: {
        selector: '.athing',
        fields: extractStoryFields,
      },
    },

    'stories.ask': {
      method: 'read',
      navigate: '/ask',
      waitFor: '.athing',
      extract: {
        selector: '.athing',
        fields: extractStoryFields,
      },
    },

    'stories.show': {
      method: 'read',
      navigate: '/show',
      waitFor: '.athing',
      extract: {
        selector: '.athing',
        fields: extractStoryFields,
      },
    },

    'stories.jobs': {
      method: 'read',
      navigate: '/jobs',
      waitFor: '.athing',
      extract: {
        selector: '.athing',
        fields: {
          title: '.titleline > a',
          url: { selector: '.titleline > a', attribute: 'href' },
          time: '.age',
        },
      },
    },

    // ── User profile ────────────────────────────────────────────────────────
    'user.profile': {
      method: 'read',
      // :username is substituted from params at call time
      navigate: '/user?id=:username',
      waitFor: '.hnuser',
      extract: {
        selector: 'table tr',
        fields: {
          label: 'td:first-child',
          value: 'td:last-child',
        },
      },
    },

    // ── Item / story detail ─────────────────────────────────────────────────
    'item.detail': {
      method: 'read',
      navigate: '/item?id=:id',
      waitFor: '.fatitem',
      extract: {
        selector: '.comtr',
        fields: {
          author: '.hnuser',
          text:   '.commtext',
          time:   '.age',
          indent: { selector: '.ind img', attribute: 'width', transform: 'number' },
        },
      },
    },
  },
};

export default hackernewsAdapter;
