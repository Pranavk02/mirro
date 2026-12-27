import { newId, type Obj, type ObjType } from './board.ts'

type Seed = Partial<Obj> & { id: string; type: ObjType }
const o = (type: ObjType, x: number, y: number, w: number, h: number, text: string, color?: string): Seed =>
  ({ id: newId(), type, x, y, w, h, text, color })

export const TEMPLATES = {
  retro: {
    name: 'Retrospective',
    build: () => [
      o('text', 0, -90, 700, 50, 'Sprint retrospective'),
      ...([['Went well', 'green', 'What should we keep doing?'], ['To improve', 'pink', 'What slowed us down?'], ['Action items', 'blue', 'Who does what, by when?']] as const)
        .flatMap(([t, c, hint], i) => [o('frame', i * 460, 0, 430, 640, t), o('sticky', i * 460 + 25, 50, 180, 180, hint, c)]),
    ],
  },
  journey: {
    name: 'User journey',
    build: () => {
      const stages = ['Discover', 'Sign up', 'First use', 'Regular use', 'Recommend']
      const rows = [['Doing', 'yellow'], ['Thinking', 'blue'], ['Feeling', 'pink'], ['Opportunities', 'green']] as const
      const heads = stages.map((s, i) => o('rect', 160 + i * 220, 0, 190, 64, s))
      return [
        o('text', 0, -90, 700, 50, 'User journey map'), ...heads,
        ...heads.slice(1).map((h, i): Seed => ({ ...o('connector', 0, 0, 0, 0, ''), from: heads[i]!.id, to: h.id })),
        ...rows.flatMap(([r, c], j) => [
          o('text', 0, 170 + j * 200, 150, 40, r),
          ...stages.map((_, i) => o('sticky', 165 + i * 220, 100 + j * 200, 180, 180, '', c)),
        ]),
      ]
    },
  },
} satisfies Record<string, { name: string; build: () => Seed[] }>
export type TemplateId = keyof typeof TEMPLATES
