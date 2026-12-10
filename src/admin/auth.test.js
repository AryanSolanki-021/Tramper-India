import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { supabaseMock } = vi.hoisted(() => ({
  supabaseMock: {
    auth: {
      getUser: vi.fn(),
      signInWithPassword: vi.fn(),
    },
    from: vi.fn(),
  },
}))

vi.mock('../lib/supabase', () => ({ supabase: supabaseMock }))

import { signInAdmin, verifyAdminAccess } from './auth'

function mockMembership(result) {
  const maybeSingle = vi.fn().mockResolvedValue(result)
  const eq = vi.fn(() => ({ maybeSingle }))
  const select = vi.fn(() => ({ eq }))
  supabaseMock.from.mockReturnValue({ select })
  return { select, eq, maybeSingle }
}

describe('admin authentication', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('authenticates an administrator by the signed-in user ID', async () => {
    const user = { id: 'admin-uid', email: 'admin@example.com' }
    supabaseMock.auth.signInWithPassword.mockResolvedValue({ error: null })
    supabaseMock.auth.getUser.mockResolvedValue({ data: { user }, error: null })
    const membership = mockMembership({ data: { user_id: user.id }, error: null })

    await expect(signInAdmin(user.email, 'password')).resolves.toEqual({ status: 'authorized', user })
    expect(supabaseMock.auth.signInWithPassword).toHaveBeenCalledWith({ email: user.email, password: 'password' })
    expect(supabaseMock.from).toHaveBeenCalledWith('admin_users')
    expect(membership.select).toHaveBeenCalledWith('user_id')
    expect(membership.eq).toHaveBeenCalledWith('user_id', user.id)
  })

  it('rejects invalid credentials without checking administrator membership', async () => {
    supabaseMock.auth.signInWithPassword.mockResolvedValue({
      error: { code: 'invalid_credentials', message: 'Invalid login credentials' },
    })

    await expect(signInAdmin('admin@example.com', 'wrong')).resolves.toEqual({
      status: 'error',
      message: 'Email or password is incorrect.',
    })
    expect(supabaseMock.auth.getUser).not.toHaveBeenCalled()
    expect(supabaseMock.from).not.toHaveBeenCalled()
  })

  it('returns unauthenticated when there is no verified user', async () => {
    supabaseMock.auth.getUser.mockResolvedValue({ data: { user: null }, error: null })

    await expect(verifyAdminAccess()).resolves.toEqual({ status: 'unauthenticated' })
    expect(supabaseMock.from).not.toHaveBeenCalled()
  })

  it('returns unauthorized when the user has no administrator record', async () => {
    supabaseMock.auth.getUser.mockResolvedValue({
      data: { user: { id: 'ordinary-user' } },
      error: null,
    })
    mockMembership({ data: null, error: null })

    await expect(verifyAdminAccess()).resolves.toMatchObject({ status: 'unauthorized' })
  })

  it('reports an administrator query error separately from no membership', async () => {
    supabaseMock.auth.getUser.mockResolvedValue({
      data: { user: { id: 'admin-uid' } },
      error: null,
    })
    mockMembership({ data: null, error: { message: 'permission denied' } })
    vi.spyOn(console, 'error').mockImplementation(() => {})

    await expect(verifyAdminAccess()).resolves.toEqual({
      status: 'error',
      message: 'Unable to verify administrator access. Please try again.',
    })
  })
})
