import { supabase } from '../lib/supabase'

export async function verifyAdminAccess() {
  let userResult
  try {
    userResult = await supabase.auth.getUser()
  } catch (error) {
    console.error('Unable to verify the Supabase user session.', error)
    return { status: 'error', message: 'Unable to verify your sign-in session. Please try again.' }
  }

  if (userResult.error) {
    console.error('Unable to verify the Supabase user session.', userResult.error)
    return { status: 'error', message: 'Unable to verify your sign-in session. Please try again.' }
  }

  const user = userResult.data.user
  if (!user) return { status: 'unauthenticated' }

  let membershipResult
  try {
    membershipResult = await supabase
      .from('admin_users')
      .select('user_id')
      .eq('user_id', user.id)
      .maybeSingle()
  } catch (error) {
    console.error('Unable to query administrator membership.', error)
    return { status: 'error', message: 'Unable to verify administrator access. Please try again.' }
  }

  if (membershipResult.error) {
    console.error('Unable to query administrator membership.', membershipResult.error)
    return { status: 'error', message: 'Unable to verify administrator access. Please try again.' }
  }

  if (!membershipResult.data) {
    return {
      status: 'unauthorized',
      message: 'This account is not authorized to access the admin panel.',
    }
  }

  return { status: 'authorized', user }
}

export async function signInAdmin(email, password) {
  try {
    const { error } = await supabase.auth.signInWithPassword({ email, password })
    if (error) {
      const message = error.code === 'invalid_credentials'
        ? 'Email or password is incorrect.'
        : error.code === 'email_not_confirmed'
          ? 'Please confirm your email before signing in.'
          : error.message || 'Unable to sign in. Please try again.'
      return { status: 'error', message }
    }
  } catch (error) {
    console.error('Unable to sign in with Supabase Auth.', error)
    return { status: 'error', message: 'Unable to sign in right now. Please try again.' }
  }

  return verifyAdminAccess()
}
