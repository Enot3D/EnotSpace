import { workspaceRequest } from '../services/workspace';

async function usersRequest(path, options) {
  try {
    return await workspaceRequest(path, options);
  } catch (error) {
    return { success: false, error: error.message };
  }
}

export function getAllUsers() {
  return usersRequest('/users');
}

export function updateUser(uid, data) {
  return usersRequest('/users/update', { body: { uid, ...data } });
}

export function deactivateUser(uid) {
  return updateUser(uid, { active: false });
}
