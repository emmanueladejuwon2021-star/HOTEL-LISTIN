import { createClient, Client } from '@libsql/client';
import CryptoJS from 'crypto-js';
import { User, StudentProfile, AuthSession } from '../types/auth';
import { validateMatricOrStaffNo, validatePassword } from '../utils/validation';

/**
 * Parameters required when a user attempts to log into the application.
 */
export interface LoginParams {
  identifier: string; // Matriculation number for students or staff identification number
  password: string;   // User's secret password
}

/**
 * Service class that handles all user authentication, login checks, database setup,
 * session verification, and account validation against the Turso libSQL database.
 * 
 * SECURITY NOTE: This is a client-side service connecting directly to the DB for prototype purposes.
 * In production, all DB credentials and auth logic MUST be moved behind a secure backend API proxy.
 * Tokens use HMAC-SHA256 signing. Passwords use PBKDF2.
 */
export class AuthService {
  private static db: Client | null = null;
  private static readonly JWT_SECRET = process.env.JWT_SECRET || 'unilagstay-fallback-secret-CHANGE-IN-PRODUCTION';

  /**
   * Generates a cryptographically suitable random salt for password hashing.
   */
  public static generateSalt(): string {
    return CryptoJS.lib.WordArray.random(16).toString();
  }

  /**
   * Hashes a password using PBKDF2 (more resistant than plain SHA256).
   * @param password - Plain text password
   * @param salt - Unique salt for this user
   * @returns Hashed password string
   */
  public static hashPassword(password: string, salt: string): string {
    // 10000 iterations, 256-bit key
    return CryptoJS.PBKDF2(password, salt, { keySize: 256 / 32, iterations: 10000 }).toString();
  }

  /**
   * Creates a signed session token using HMAC-SHA256.
   */
  private static createSignedToken(userId: string): string {
    const payload = {
      sub: userId,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + (7 * 24 * 60 * 60) // 7 days
    };
    const payloadStr = JSON.stringify(payload);
    const payloadB64 = CryptoJS.enc.Base64.stringify(CryptoJS.enc.Utf8.parse(payloadStr));
    const signature = CryptoJS.HmacSHA256(payloadB64, AuthService.JWT_SECRET).toString();
    return `${payloadB64}.${signature}`;
  }

  /**
   * Verifies a signed session token.
   */
  private static verifySignedToken(token: string): { userId: string; valid: boolean } {
    try {
      const [payloadB64, signature] = token.split('.');
      if (!payloadB64 || !signature) return { userId: '', valid: false };

      const expectedSig = CryptoJS.HmacSHA256(payloadB64, AuthService.JWT_SECRET).toString();
      if (signature !== expectedSig) return { userId: '', valid: false };

      const payloadStr = CryptoJS.enc.Utf8.stringify(CryptoJS.enc.Base64.parse(payloadB64));
      const payload = JSON.parse(payloadStr);
      if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) {
        return { userId: '', valid: false };
      }
      return { userId: payload.sub, valid: true };
    } catch {
      return { userId: '', valid: false };
    }
  }

  public static getDbClient(): Client {
    if (!AuthService.db) {
      const url = process.env.TURSO_DATABASE_URL || 'file:unilagstay_local.db';
      const authToken = process.env.TURSO_AUTH_TOKEN || undefined;
      AuthService.db = createClient({ url, authToken });
    }
    return AuthService.db;
  }

  public static async initializeSchema(): Promise<void> {
    const client = AuthService.getDbClient();

    await client.batch([
      `CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        matric_or_staff_no TEXT UNIQUE NOT NULL,
        full_name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        phone_number TEXT NOT NULL,
        role TEXT CHECK(role IN ('STUDENT', 'PORTER', 'WARDEN', 'MAINTENANCE', 'ADMIN')) NOT NULL,
        gender TEXT CHECK(gender IN ('MALE', 'FEMALE')) NOT NULL,
        password_hash TEXT NOT NULL,
        password_salt TEXT NOT NULL,
        profile_photo_url TEXT,
        is_active INTEGER DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );`,
      `CREATE TABLE IF NOT EXISTS student_profiles (
        user_id TEXT PRIMARY KEY,
        faculty TEXT NOT NULL,
        department TEXT NOT NULL,
        level INTEGER NOT NULL,
        campus TEXT CHECK(campus IN ('MAIN_CAMPUS', 'CMUL_IDI_ARABA')) NOT NULL,
        priority_category TEXT CHECK(priority_category IN ('FRESHER', 'FINALIST', 'SCHOLAR', 'SPECIAL_NEEDS', 'STALLITE')) NOT NULL,
        fees_paid INTEGER DEFAULT 0,
        clearance_status TEXT CHECK(clearance_status IN ('NOT_STARTED', 'PENDING', 'APPROVED', 'REJECTED')) DEFAULT 'NOT_STARTED',
        residency_status TEXT DEFAULT 'PENDING_CHECKIN',
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );`
    ], 'write');

    try {
      await client.execute({ sql: `ALTER TABLE users ADD COLUMN password_salt TEXT`, args: [] });
    } catch {
      // Column already exists
    }
  }

  static async login(params: LoginParams): Promise<AuthSession> {
    const idValidation = validateMatricOrStaffNo(params.identifier);
    if (!idValidation.isValid) {
      throw new Error(idValidation.error);
    }

    const passValidation = validatePassword(params.password);
    if (!passValidation.isValid) {
      throw new Error(passValidation.error);
    }

    const cleanId = params.identifier.trim().toUpperCase();
    const client = AuthService.getDbClient();

    const userResult = await client.execute({
      sql: `SELECT id, matric_or_staff_no, full_name, email, phone_number, role, gender, password_hash, password_salt, profile_photo_url, is_active, created_at
            FROM users WHERE matric_or_staff_no = ? AND is_active = 1`,
      args: [cleanId]
    });

    if (userResult.rows.length === 0) {
      throw new Error('Account not found. Please verify your UNILAG Matriculation or Staff Number.');
    }

    const row = userResult.rows[0];
    const storedSalt = String(row.password_salt || '');
    const expectedHash = AuthService.hashPassword(params.password, storedSalt);
    const storedHash = String(row.password_hash);

    if (expectedHash !== storedHash) {
      throw new Error('Invalid credentials. Password verification failed.');
    }

    const user: User = {
      id: String(row.id),
      matricOrStaffNo: String(row.matric_or_staff_no),
      fullName: String(row.full_name),
      email: String(row.email),
      phoneNumber: String(row.phone_number),
      role: String(row.role) as User['role'],
      gender: String(row.gender) as User['gender'],
      profilePhotoUrl: row.profile_photo_url ? String(row.profile_photo_url) : undefined,
      isActive: Boolean(row.is_active),
      createdAt: String(row.created_at)
    };

    let studentProfile: StudentProfile | undefined = undefined;

    if (user.role === 'STUDENT') {
      const profileResult = await client.execute({
        sql: `SELECT user_id, faculty, department, level, campus, priority_category, fees_paid, clearance_status
              FROM student_profiles WHERE user_id = ?`,
        args: [user.id]
      });

      if (profileResult.rows.length > 0) {
        const pRow = profileResult.rows[0];
        studentProfile = {
          userId: String(pRow.user_id),
          faculty: String(pRow.faculty),
          department: String(pRow.department),
          level: Number(pRow.level),
          campus: String(pRow.campus) as StudentProfile['campus'],
          priorityCategory: String(pRow.priority_category) as StudentProfile['priorityCategory'],
          feesPaid: Boolean(pRow.fees_paid),
          clearanceStatus: String(pRow.clearance_status) as StudentProfile['clearanceStatus']
        };
      }
    }

    const token = AuthService.createSignedToken(user.id);

    return {
      user,
      studentProfile,
      token
    };
  }

  static async validateSession(token: string, userId: string): Promise<AuthSession> {
    if (!token || !userId) {
      throw new Error('Session invalid: Missing token or user identity.');
    }

    const verification = AuthService.verifySignedToken(token);
    if (!verification.valid || verification.userId !== userId) {
      throw new Error('Session invalid: Session token signature verification failed or expired.');
    }

    const client = AuthService.getDbClient();

    const userResult = await client.execute({
      sql: `SELECT id, matric_or_staff_no, full_name, email, phone_number, role, gender, profile_photo_url, is_active, created_at
            FROM users WHERE id = ? AND is_active = 1`,
      args: [userId]
    });

    if (userResult.rows.length === 0) {
      throw new Error('Session expired or account deactivated. Please log in again.');
    }

    const row = userResult.rows[0];

    const user: User = {
      id: String(row.id),
      matricOrStaffNo: String(row.matric_or_staff_no),
      fullName: String(row.full_name),
      email: String(row.email),
      phoneNumber: String(row.phone_number),
      role: String(row.role) as User['role'],
      gender: String(row.gender) as User['gender'],
      profilePhotoUrl: row.profile_photo_url ? String(row.profile_photo_url) : undefined,
      isActive: Boolean(row.is_active),
      createdAt: String(row.created_at)
    };

    let studentProfile: StudentProfile | undefined = undefined;

    if (user.role === 'STUDENT') {
      const profileResult = await client.execute({
        sql: `SELECT user_id, faculty, department, level, campus, priority_category, fees_paid, clearance_status
              FROM student_profiles WHERE user_id = ?`,
        args: [user.id]
      });

      if (profileResult.rows.length > 0) {
        const pRow = profileResult.rows[0];
        studentProfile = {
          userId: String(pRow.user_id),
          faculty: String(pRow.faculty),
          department: String(pRow.department),
          level: Number(pRow.level),
          campus: String(pRow.campus) as StudentProfile['campus'],
          priorityCategory: String(pRow.priority_category) as StudentProfile['priorityCategory'],
          feesPaid: Boolean(pRow.fees_paid),
          clearanceStatus: String(pRow.clearance_status) as StudentProfile['clearanceStatus']
        };
      }
    }

    return {
      user,
      studentProfile,
      token
    };
  }

  static async logout(userId: string): Promise<boolean> {
    // Client-side token is discarded by the store. In a real backend, invalidate server-side sessions.
    if (!userId) {
      return false;
    }
    return true;
  }
}
