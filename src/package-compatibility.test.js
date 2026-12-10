import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ArrowRight } from 'lucide-react'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'

describe('package compatibility', () => {
  it('renders the packages route and navigation link', () => {
    const markup = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        { initialEntries: ['/packages'] },
        createElement('nav', null, createElement(Link, { to: '/packages' }, 'Explore packages')),
        createElement(
          Routes,
          null,
          createElement(Route, {
            path: '/packages',
            element: createElement('h1', null, 'Explore Our Packages'),
          }),
        ),
      ),
    )

    expect(markup).toContain('href="/packages"')
    expect(markup).toContain('Explore Our Packages')
  })

  it('renders a lucide icon as an SVG', () => {
    const markup = renderToStaticMarkup(createElement(ArrowRight))

    expect(markup).toContain('<svg')
  })
})
