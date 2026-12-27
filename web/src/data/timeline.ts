/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

type Period = {
  label: `Q${1 | 2 | 3 | 4} ${number}` | 'Unscheduled'
  features: { id: string; title: string; description: string }[]
}

// Include only Thunderbolt projects labeled “Public Roadmap”. Keep feature IDs stable when a target quarter changes.
const periods: Period[] = [
  {
    label: 'Q4 2026',
    features: [
      {
        id: 'admin-dashboard',
        title: 'Enterprise admin',
        description:
          'Give new teammates a working setup from their first sign-in. Admins will be able to manage access, choose sign-in methods, and make models and agents available across the team.',
      },
    ],
  },
  {
    label: 'Q1 2027',
    features: [
      {
        id: 'usage',
        title: 'Token and cost tracking',
        description:
          'See how many tokens you use and what they cost. Team admins could also follow usage across their organization and see how it affects their budget.',
      },
      {
        id: 'interactive-apps',
        title: 'Mini apps that follow your work',
        description:
          'Ask about the part of a mini app you’re looking at, such as a selection in a document. We want your agent to see what’s changed since your last message and use the tools the app provides.',
      },
      {
        id: 'temporary-chats',
        title: 'Temporary chats and retention controls',
        description:
          'Start a conversation that stays out of your history and doesn’t sync to other devices. For chats you want to keep for a while, we’re exploring ways to choose when they expire.',
      },
      {
        id: 'agent-creation',
        title: 'Create your own agents',
        description:
          'Create an agent for a task you do often. You’ll be able to see which tools and skills it uses and start or stop it when you need to.',
      },
      {
        id: 'agent-environments',
        title: 'Choose where your agent works',
        description:
          'Try a task in a sandbox, run it in the cloud, or give your agent access to your computer when it needs to work with local files.',
      },
      {
        id: 'workspace-switching',
        title: 'Switch between workspaces',
        description:
          'Stay signed in to your personal and work accounts at the same time. Switch between them from a menu while each workspace keeps its own conversations and settings separate.',
      },
      {
        id: 'background-agents',
        title: 'Background agents',
        description:
          'Imagine asking an agent to prepare a briefing when an email arrives. We’re exploring how to run tasks on a schedule or in response to events, even when Thunderbolt is closed.',
      },
      {
        id: 'computer-use',
        title: 'Computer use',
        description:
          'We’re exploring ways for an agent to work with apps on your computer. That could help with tasks that span several windows, even when the apps don’t have a Thunderbolt connection.',
      },
    ],
  },
  {
    label: 'Q2 2027',
    features: [
      {
        id: 'command-review',
        title: 'Automatic command review',
        description:
          'A second model could review the commands your agent wants to run. The aim is to let routine steps proceed and bring decisions that need a closer look back to you.',
      },
      {
        id: 'cli',
        title: 'Skills and synced settings in the terminal app',
        description:
          'Use Thunderbolt skills in your terminal and sync your settings across devices. In long chats, the terminal app will summarize earlier messages so you can keep working without starting over.',
      },
      {
        id: 'mini-app-store',
        title: 'Mini app marketplace',
        description:
          'Search for mini app templates yourself or ask your agent to find one. For example, if you want to turn an outline into slides, your agent could open a presentation editor for you.',
      },
      {
        id: 'thunderbolt-cloud',
        title: 'Thunderbolt Cloud',
        description:
          'Use Thunderbolt without running your own server. We’re planning a paid, hosted service with open-weight AI models, built-in search, and sync across devices.',
      },
    ],
  },
]

export const timeline = periods.map((period) => ({
  ...period,
  id: period.label.toLowerCase().replace(' ', '-'),
}))
