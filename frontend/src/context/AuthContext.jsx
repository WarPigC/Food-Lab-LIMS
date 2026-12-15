import React, { createContext, useState, useEffect, useRef } from 'react';
import axios from 'axios';
import API_URL from '../utils/api';

export const AuthContext = createContext();

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(() => {
    try {
      // Remove any legacy token left over in localStorage from dual-mode phase
      localStorage.removeItem('token');
      const storedUser = localStorage.getItem('user');
      if (storedUser) {
        const parsed = JSON.parse(storedUser);
        if (parsed && typeof parsed === 'object') {
          if ('token' in parsed) {
            delete parsed.token;
            localStorage.setItem('user', JSON.stringify(parsed));
          }
          return parsed;
        }
      }
    } catch (e) {
      localStorage.removeItem('user');
    }
    return null;
  });
  const [loading] = useState(false);

  // In-place re-authentication modal state.
  // Note: Managed directly here rather than via ModalContext because:
  // 1. AuthProvider sits above ModalProvider in main.jsx, so useModal() is not accessible here.
  // 2. ModalContext only supports confirm/error/input; not custom credential forms with inline errors.
  // 3. ModalContext dismisses on backdrop click; re-auth must be non-dismissible to prevent data loss.
  const [isReAuthOpen, setIsReAuthOpen] = useState(false);

  const isReAuthOpenRef = useRef(false);
  const userRef = useRef(null);

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  useEffect(() => {
    const storedUser = localStorage.getItem('user');
    if (storedUser) {
      try {
        const parsedUser = JSON.parse(storedUser);
        // If Admin Officer, sync latest job groups from DB in background
        if (parsedUser?.role === 'ADMIN_OFFICER') {
          axios.get(`${API_URL}/api/users/job-groups`).then(res => {
            if (Array.isArray(res.data?.jobGroups)) {
              setUser(prev => {
                if (!prev) return prev;
                const synced = { ...prev, jobGroups: res.data.jobGroups };
                localStorage.setItem('user', JSON.stringify(synced));
                return synced;
              });
            }
          }).catch(() => {});
        }
      } catch (e) {}
    }
  }, []);

  // Axios Response Interceptor to catch 401 token expiration
  useEffect(() => {
    const interceptor = axios.interceptors.response.use(
      (response) => response,
      (error) => {
        const reqUrl = error.config?.url || '';
        // Guard 3: Never intercept auth credential endpoints themselves
        if (
          reqUrl.includes('/api/auth/renew-session') ||
          reqUrl.includes('/api/auth/login') ||
          reqUrl.includes('/api/auth/verify-otp') ||
          reqUrl.includes('/api/auth/update-profile')
        ) {
          return Promise.reject(error);
        }

        // Only handle HTTP 401
        if (error.response?.status !== 401) {
          return Promise.reject(error);
        }

        // Guard 1: Handle token expiration, missing cookie, or invalid token for active sessions
        const message = error.response?.data?.message;
        if (
          message !== 'Not authorized, token expired' &&
          message !== 'Not authorized, no token' &&
          message !== 'Not authorized, token failed'
        ) {
          return Promise.reject(error);
        }

        // Guard 4: Do not trigger if there is no active session
        const hasSession = !!(userRef.current || localStorage.getItem('user'));
        if (!hasSession) {
          return Promise.reject(error);
        }

        // Guard 2: If the re-auth modal is already open, do not open another one
        if (isReAuthOpenRef.current) {
          return Promise.reject(error);
        }

        // Open re-auth modal
        isReAuthOpenRef.current = true;
        setIsReAuthOpen(true);

        return Promise.reject(error);
      }
    );

    return () => {
      axios.interceptors.response.eject(interceptor);
    };
  }, []);

  const openReAuthModal = () => {
    isReAuthOpenRef.current = true;
    setIsReAuthOpen(true);
  };

  const closeReAuthModal = () => {
    isReAuthOpenRef.current = false;
    setIsReAuthOpen(false);
  };

  const renewSession = async (password) => {
    const currentUser = userRef.current || JSON.parse(localStorage.getItem('user') || 'null');
    const email = currentUser?.email;
    if (!email) {
      throw new Error('User email not found. Please log in again.');
    }

    const res = await axios.post(`${API_URL}/api/auth/renew-session`, { email, password });

    const userData = {
      _id: res.data._id,
      name: res.data.name,
      email: res.data.email,
      role: res.data.role,
      department: res.data.department,
      branch: res.data.branch,
      requiresPasswordChange: res.data.requiresPasswordChange,
      lastBackupAt: res.data.lastBackupAt || null,
      jobGroups: res.data.jobGroups || [],
    };
    localStorage.setItem('user', JSON.stringify(userData));
    setUser(userData);

    closeReAuthModal();
    return res.data;
  };

  const login = async (email, password) => {
    const res = await axios.post(`${API_URL}/api/auth/login`, { email, password });
    const userData = {
      _id: res.data._id,
      name: res.data.name,
      email: res.data.email,
      role: res.data.role,
      department: res.data.department,
      branch: res.data.branch,
      requiresPasswordChange: res.data.requiresPasswordChange,
      lastBackupAt: res.data.lastBackupAt || null,
      jobGroups: res.data.jobGroups || [],
    };
    localStorage.setItem('user', JSON.stringify(userData));
    setUser(userData);
    return userData;
  };

  const updateJobGroups = async (newGroups) => {
    // Optimistic local state update
    setUser(prev => {
      const updated = { ...prev, jobGroups: newGroups };
      localStorage.setItem('user', JSON.stringify(updated));
      return updated;
    });

    try {
      const res = await axios.put(`${API_URL}/api/users/job-groups`, { jobGroups: newGroups });
      if (res.data?.jobGroups) {
        setUser(prev => {
          const synced = { ...prev, jobGroups: res.data.jobGroups };
          localStorage.setItem('user', JSON.stringify(synced));
          return synced;
        });
      }
      return res.data;
    } catch (err) {
      console.error('Failed to sync job groups to server:', err);
      throw err;
    }
  };

  const logout = async () => {
    try {
      await axios.post(`${API_URL}/api/auth/logout`);
    } catch {
      // Ignore network errors or offline state on logout
    }
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    delete axios.defaults.headers.common['Authorization'];
    closeReAuthModal();
    setUser(null);
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        setUser,
        login,
        logout,
        loading,
        isReAuthOpen,
        openReAuthModal,
        closeReAuthModal,
        renewSession,
        updateJobGroups,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};
