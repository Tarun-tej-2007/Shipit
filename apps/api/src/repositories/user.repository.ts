import type { User } from '@prisma/client';
import { prisma } from './prisma.js';

export interface CreateUserParams {
  email: string;
  name: string;
  passwordHash: string;
}

export const userRepository = {
  async findByEmail(email: string): Promise<User | null> {
    return prisma.user.findUnique({
      where: { email: email.toLowerCase() },
    });
  },

  async findById(id: string): Promise<User | null> {
    return prisma.user.findUnique({
      where: { id },
    });
  },

  async create(data: CreateUserParams): Promise<User> {
    return prisma.user.create({
      data: {
        email: data.email.toLowerCase(),
        name: data.name,
        passwordHash: data.passwordHash,
      },
    });
  },
};
