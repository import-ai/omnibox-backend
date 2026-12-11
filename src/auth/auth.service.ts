import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { JsonWebTokenError, JwtService, TokenExpiredError } from '@nestjs/jwt';
import { isEmail } from 'class-validator';
import { I18nService } from 'nestjs-i18n';
import { AppException } from 'omniboxd/common/exceptions/app.exception';
import { GroupsService } from 'omniboxd/groups/groups.service';
import { MailService } from 'omniboxd/mail/mail.service';
import { NamespaceRole } from 'omniboxd/namespaces/entities/namespace-member.entity';
import { NamespacesService } from 'omniboxd/namespaces/namespaces.service';
import { PermissionsService } from 'omniboxd/permissions/permissions.service';
import { ResourcePermission } from 'omniboxd/permissions/resource-permission.enum';
import { ResourcesService } from 'omniboxd/resources/resources.service';
import { SmsService } from 'omniboxd/sms/sms.service';
import { CreateUserDto } from 'omniboxd/user/dto/create-user.dto';
import { User } from 'omniboxd/user/entities/user.entity';
import { UserService } from 'omniboxd/user/user.service';
import { Transaction, transaction } from 'omniboxd/utils/transaction-utils';
import { appendQueryParams, appendTokenToUrl } from 'omniboxd/utils/url-utils';
import { DataSource } from 'typeorm';

import { SendEmailOtpResponseDto } from './dto/email-otp.dto';
import { UserInvitationDto } from './dto/invitation.dto';
import { InvitePayloadDto } from './dto/invite-payload.dto';
import { SendPhoneOtpResponseDto } from './dto/phone-otp.dto';
import { SignUpPayloadDto } from './dto/signup-payload.dto';
import { OtpService } from './otp.service';
import { setRegistrationInviteCode } from './registration-invite-code';
import { SocialService } from './social.service';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly knownErrors = [JsonWebTokenError, TokenExpiredError];

  constructor(
    private readonly jwtService: JwtService,
    private readonly userService: UserService,
    private readonly mailService: MailService,
    private readonly smsService: SmsService,
    private readonly namespaceService: NamespacesService,
    private readonly groupsService: GroupsService,
    private readonly permissionsService: PermissionsService,
    private readonly dataSource: DataSource,
    private readonly i18n: I18nService,
    private readonly otpService: OtpService,
    private readonly socialService: SocialService,
    private readonly resourcesService: ResourcesService,
  ) {}

  async verify(
    identifier: string,
    password: string,
    type?: 'email' | 'phone',
  ): Promise<any> {
    const user = await this.userService.verify(identifier, password, type);
    if (!user) {
      if (type === 'phone') {
        const userByPhone = await this.userService.findByPhone(identifier);
        if (!userByPhone) {
          const message = this.i18n.t('auth.errors.phoneNotFoundToSignUp');
          throw new AppException(
            message,
            'USER_NOT_FOUND',
            HttpStatus.NOT_FOUND,
          );
        }
      } else if (isEmail(identifier)) {
        const userUseEmail = await this.userService.findByEmail(identifier);
        if (!userUseEmail) {
          const message = this.i18n.t('auth.errors.userNotFoundToSignUp');
          throw new AppException(
            message,
            'USER_NOT_FOUND',
            HttpStatus.NOT_FOUND,
          );
        }
      }
      const message = this.i18n.t('auth.errors.invalidCredentials');
      throw new AppException(
        message,
        'INVALID_CREDENTIALS',
        HttpStatus.FORBIDDEN,
      );
    }
    return {
      id: user.id,
      email: user.email,
      username: user.username,
    };
  }

  login(user: User) {
    return {
      id: user.id,
      access_token: this.jwtService.sign({
        sub: user.id,
        username: user.username,
      }),
    };
  }

  /**
   * Send OTP to email for login only
   * Does NOT send email if user doesn't exist
   */
  async sendOTP(
    email: string,
    baseUrl: string,
  ): Promise<SendEmailOtpResponseDto> {
    const account = await this.userService.findByEmail(email);
    const exists = !!account;

    // Don't send email for unregistered users (login only)
    if (!exists) {
      return { exists: false, sent: false };
    }

    // Generate OTP code and magic link token
    const { code, magicToken } = await this.otpService.generateOtp(email);

    // Build magic link URL
    const magicLink = appendTokenToUrl(baseUrl, magicToken);

    // Send email with both code and link
    await this.mailService.sendOTPEmail(email, code, magicLink);

    return { exists: true, sent: true };
  }

  /**
   * Send OTP to email for signup only
   */
  async sendSignupOTP(
    email: string,
    baseUrl: string,
    inviteCode?: string,
  ): Promise<SendEmailOtpResponseDto> {
    const account = await this.userService.findByEmail(email);

    if (account) {
      // User already exists, should login instead
      return { exists: true, sent: false };
    }

    // Generate OTP code and magic link token for new user
    const { code, magicToken } = await this.otpService.generateOtp(
      email,
      'email',
      inviteCode,
    );

    // Build magic link URL
    const magicLink = appendTokenToUrl(baseUrl, magicToken);

    // Send email with both code and link
    await this.mailService.sendOTPEmail(email, code, magicLink);

    return { exists: false, sent: true };
  }

  /**
   * Verify OTP and complete registration or login
   */
  async verifyOTP(
    email: string,
    code: string,
    lang?: string,
    inviteCode?: string,
  ) {
    // Verify the OTP code
    const verified = await this.otpService.verifyOtp(email, code);
    return this.handleAuthenticationOrRegistration(
      email,
      lang,
      verified.registrationInviteCode ?? inviteCode,
    );
  }

  /**
   * Verify magic link token and complete registration or login
   */
  async verifyMagicLink(token: string, lang?: string) {
    // Verify the magic link token and get email
    const verified = await this.otpService.verifyMagicToken(token);
    return this.handleAuthenticationOrRegistration(
      verified.contact,
      lang,
      verified.registrationInviteCode,
    );
  }

  /**
   * Handle authentication for existing users or registration for new users
   * Used by both OTP and magic link authentication flows
   */
  private async handleAuthenticationOrRegistration(
    email: string,
    lang?: string,
    inviteCode?: string,
  ) {
    // Check if user already exists
    const existingUser = await this.userService.findByEmail(email);

    if (existingUser) {
      // User exists - login
      return {
        id: existingUser.id,
        is_new_user: false,
        access_token: this.jwtService.sign({
          sub: existingUser.id,
          username: existingUser.username,
        }),
      };
    }

    // User doesn't exist - register
    return await transaction(this.dataSource.manager, async (tx) => {
      const manager = tx.entityManager;

      // Extract username from email
      const emailUsername = email.split('@')[0];

      // Generate valid username (handles conflicts)
      const username = await this.socialService.getValidUsername(
        emailUsername,
        manager,
      );

      // Create user with empty password
      await setRegistrationInviteCode(tx, inviteCode);
      const user = await this.userService.create(
        {
          email,
          username,
          password: '',
          lang,
        },
        manager,
      );

      // Create user namespace and record it as the registration space.
      const namespace = await this.namespaceService.createUserNamespace(
        user.id,
        user.username,
        tx,
        lang,
      );
      await manager.update(User, user.id, {
        registrationNamespaceId: namespace.id,
      });

      return {
        id: user.id,
        is_new_user: true,
        access_token: this.jwtService.sign({
          sub: user.id,
          username: user.username,
        }),
        namespace_id: namespace.id,
      };
    });
  }

  /**
   * Send OTP to phone for login only
   * Does NOT send SMS if user doesn't exist
   */
  async sendPhoneOTP(phone: string): Promise<SendPhoneOtpResponseDto> {
    const account = await this.userService.findByPhone(phone);
    const exists = !!account;

    // Don't send SMS for unregistered users (login only)
    if (!exists) {
      return { exists: false, sent: false };
    }

    // Generate OTP code
    const { code } = await this.otpService.generateOtp(phone, 'sms');

    // Send SMS with code
    await this.smsService.sendOtp(phone, code);

    return { exists: true, sent: true };
  }

  /**
   * Send OTP to phone for signup only
   */
  async sendSignupPhoneOTP(
    phone: string,
    inviteCode?: string,
  ): Promise<SendPhoneOtpResponseDto> {
    const account = await this.userService.findByPhone(phone);

    if (account) {
      // User already exists, should login instead
      return { exists: true, sent: false };
    }

    // Generate OTP code for new user
    const { code } = await this.otpService.generateOtp(
      phone,
      'sms',
      inviteCode,
    );

    // Send SMS with code
    await this.smsService.sendOtp(phone, code);

    return { exists: false, sent: true };
  }

  /**
   * Verify phone OTP and complete registration or login
   */
  async verifyPhoneOTP(
    phone: string,
    code: string,
    lang?: string,
    inviteCode?: string,
  ) {
    // Verify the OTP code
    const verified = await this.otpService.verifyOtp(phone, code);
    return this.handlePhoneAuthenticationOrRegistration(
      phone,
      lang,
      verified.registrationInviteCode ?? inviteCode,
    );
  }

  /**
   * Handle authentication for existing users or registration for new users (phone)
   */
  private async handlePhoneAuthenticationOrRegistration(
    phone: string,
    lang?: string,
    inviteCode?: string,
  ) {
    // Check if user already exists
    const existingUser = await this.userService.findByPhone(phone);

    if (existingUser) {
      // User exists - login
      return {
        id: existingUser.id,
        is_new_user: false,
        access_token: this.jwtService.sign({
          sub: existingUser.id,
          username: existingUser.username,
        }),
      };
    }

    // Attempt to create new user
    try {
      return await transaction(this.dataSource.manager, async (tx) => {
        const manager = tx.entityManager;

        // Extract username from phone (last 4 digits + random suffix)
        const phoneSuffix = phone.slice(-4);
        const phoneUsername = `user_${phoneSuffix}`;

        // Generate valid username (handles conflicts)
        const username = await this.socialService.getValidUsername(
          phoneUsername,
          manager,
        );

        // Create user with phone binding
        await setRegistrationInviteCode(tx, inviteCode);
        const user = await this.userService.createUserWithPhone(
          {
            phone,
            username,
            lang,
          },
          manager,
        );

        // Create user namespace and record it as the registration space.
        const namespace = await this.namespaceService.createUserNamespace(
          user.id,
          user.username,
          tx,
          lang,
        );
        await manager.update(User, user.id, {
          registrationNamespaceId: namespace.id,
        });

        return {
          id: user.id,
          is_new_user: true,
          access_token: this.jwtService.sign({
            sub: user.id,
            username: user.username,
          }),
          namespace_id: namespace.id,
        };
      });
    } catch (error) {
      // Handle race condition: if another request created the user first,
      // look them up and return their token
      if (
        error.code === '23505' ||
        error?.query?.includes('IDX_user_bindings_login_type_login_id') ||
        error?.detail?.includes('IDX_user_bindings_login_type_login_id')
      ) {
        const retryUser = await this.userService.findByPhone(phone);
        if (retryUser) {
          return {
            id: retryUser.id,
            is_new_user: false,
            access_token: this.jwtService.sign({
              sub: retryUser.id,
              username: retryUser.username,
            }),
          };
        }
      }
      throw error;
    }
  }

  private async getSignUpToken(email: string) {
    const account = await this.userService.findByEmail(email);
    if (account) {
      const message = this.i18n.t('auth.errors.emailAlreadyExists');
      throw new AppException(message, 'EMAIL_EXISTS', HttpStatus.BAD_REQUEST);
    }
    const payload: SignUpPayloadDto = { email };
    return this.jwtService.sign(payload, { expiresIn: '1h' });
  }

  async signUpConfirm(
    token: string,
    data: {
      username: string;
      password: string;
      lang?: string;
    },
  ) {
    const payload: SignUpPayloadDto = this.jwtVerify(token);
    const account = await this.userService.findByEmail(payload.email);
    if (account) {
      const message = this.i18n.t('auth.errors.emailAlreadyExists');
      throw new AppException(message, 'EMAIL_EXISTS', HttpStatus.BAD_REQUEST);
    }
    if (data.username.length < 2 || data.username.length > 32) {
      const message = this.i18n.t('auth.errors.usernameLength');
      throw new AppException(
        message,
        'INVALID_USERNAME_LENGTH',
        HttpStatus.BAD_REQUEST,
      );
    }
    return await transaction(this.dataSource.manager, async (tx) => {
      const manager = tx.entityManager;

      const user = await this.userService.create(
        {
          email: payload.email,
          username: data.username,
          password: data.password,
          lang: data.lang,
        },
        manager,
      );
      const namespace = await this.namespaceService.createUserNamespace(
        user.id,
        user.username,
        tx,
        data.lang,
      );
      await manager.update(User, user.id, {
        registrationNamespaceId: namespace.id,
      });
      if (payload.invitation) {
        await this.handleUserInvitation(user.id, payload.invitation, tx);
      }
      return {
        id: user.id,
        access_token: this.jwtService.sign({
          sub: user.id,
          username: user.username,
        }),
        namespace_id: namespace.id,
      };
    });
  }

  async signUpWithoutConfirm(createUser: CreateUserDto) {
    const token: string = await this.getSignUpToken(createUser.email);
    return this.signUpConfirm(token, createUser);
  }

  async invite(
    userId: string,
    email: string,
    data: {
      inviteUrl: string;
      registerUrl: string;
      namespaceId: string;
      role: NamespaceRole;
      resourceId?: string;
      permission?: ResourcePermission;
      groupId?: string;
      inviteType?: 'normal' | 'share';
    },
  ) {
    const invitation: UserInvitationDto = {
      namespaceId: data.namespaceId,
      namespaceRole: data.role,
      resourceId: data.resourceId,
      permission: data.permission,
      groupId: data.groupId,
    };

    // Fetch sender and namespace information
    const senders = await this.userService.findByIds([userId]);
    const sender = senders[0];
    const namespace = await this.namespaceService.getNamespace(
      data.namespaceId,
    );

    if (!sender || !namespace) {
      this.logger.error(
        `Failed to fetch sender or namespace: sender=${!!sender}, namespace=${!!namespace}`,
      );
      throw new AppException(
        'Failed to fetch sender or namespace information',
        'INVITE_INFO_FETCH_FAILED',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    const senderUsername = sender.username;
    const namespaceName = namespace.name;

    // Query resource name for share invite
    let resourceName: string | undefined;
    if (data.inviteType === 'share' && data.resourceId) {
      const resource = await this.resourcesService.getResourceMeta(
        data.namespaceId,
        data.resourceId,
      );
      resourceName = resource?.name;
    }

    const account = await this.userService.findByEmail(email);
    if (account) {
      const namespaceMembers = await this.namespaceService.listMembers(
        data.namespaceId,
      );
      const userInNamespace = namespaceMembers.find(
        (member) => `${member.userId}` === account.id,
      );
      if (userInNamespace) {
        // User already in namespace
        throw new AppException(
          this.i18n.t('auth.errors.userAlreadyMember'),
          'USER_ALREADY_MEMBER',
          HttpStatus.CONFLICT,
        );
      }
      const payload: InvitePayloadDto = {
        userId: account.id,
        invitation,
      };
      const token = this.jwtService.sign(payload, {
        expiresIn: '1h',
      });

      // Get receiver's language preference
      const receiverLangOption = await this.userService.getOption(
        account.id,
        'language',
      );
      const receiverLang = receiverLangOption?.value;

      const inviteUrl = appendQueryParams(data.inviteUrl, {
        user: userId,
        namespace: data.namespaceId,
        token,
      });
      await this.mailService.sendInviteEmail(
        email,
        inviteUrl,
        senderUsername,
        namespaceName,
        account.username,
        true,
        receiverLang,
        data.inviteType,
        resourceName,
      );
      return;
    }
    const payload: SignUpPayloadDto = {
      email,
      invitation,
    };
    const token = this.jwtService.sign(payload, {
      expiresIn: '7d',
    });
    const mailSendUri = appendTokenToUrl(data.registerUrl, token);
    await this.mailService.sendInviteEmail(
      email,
      mailSendUri,
      senderUsername,
      namespaceName,
      undefined,
      false,
      undefined,
      data.inviteType,
      resourceName,
    );
  }

  async inviteBatch(
    userId: string,
    emails: string[],
    data: {
      inviteUrl: string;
      registerUrl: string;
      namespaceId: string;
      role: NamespaceRole;
      resourceId?: string;
      permission?: ResourcePermission;
      groupId?: string;
      inviteType?: 'normal' | 'share';
    },
  ) {
    // Deduplicate and filter invalid emails
    const uniqueEmails = [
      ...new Set(
        emails.map((e) => e?.trim()).filter((e) => e && e.includes('@')),
      ),
    ];

    if (uniqueEmails.length === 0) {
      return;
    }

    // Get all namespace members
    const namespaceMembers = await this.namespaceService.listMembers(
      data.namespaceId,
    );
    const memberEmails = new Set(namespaceMembers.map((m) => m.email));

    // Check which emails already exist
    const alreadyMemberEmails = uniqueEmails.filter((email) =>
      memberEmails.has(email),
    );

    // If there are already member emails, throw error with specific emails
    if (alreadyMemberEmails.length > 0) {
      const i18nKey =
        alreadyMemberEmails.length === 1
          ? 'auth.errors.userAlreadyMember'
          : 'auth.errors.usersAlreadyMember';
      const message = this.i18n.t(i18nKey, {
        args: { emails: alreadyMemberEmails.join('、') },
      });
      throw new AppException(
        message,
        'USER_ALREADY_MEMBER',
        HttpStatus.CONFLICT,
      );
    }

    // All emails are not members, send invites
    await Promise.all(
      uniqueEmails.map((email) => this.invite(userId, email, data)),
    );
  }

  async inviteConfirm(token: string, currentUserId: string): Promise<void> {
    const payload: InvitePayloadDto = this.jwtVerify(token);

    // Validate that the logged-in user matches the invited user
    if (payload.userId !== currentUserId) {
      const invitedUser = await this.userService.find(payload.userId);
      const message = this.i18n.t('auth.errors.inviteUserMismatch', {
        args: { username: invitedUser.username },
      });
      throw new AppException(
        message,
        'INVITE_USER_MISMATCH',
        HttpStatus.FORBIDDEN,
      );
    }

    // Validate namespace is still active
    await this.validateNamespaceHasMembers(payload.invitation.namespaceId);

    const user = await this.userService.find(payload.userId);
    await transaction(this.dataSource.manager, async (tx) => {
      await this.handleUserInvitation(user.id, payload.invitation, tx);
    });
  }

  async acceptInvite(token: string, lang?: string, inviteCode?: string) {
    // Verify and decode the JWT token
    const payload: SignUpPayloadDto = this.jwtVerify(token);

    if (!payload.email || !payload.invitation) {
      const message = this.i18n.t('auth.errors.invalidToken');
      throw new AppException(message, 'INVALID_TOKEN', HttpStatus.UNAUTHORIZED);
    }

    const { email, invitation } = payload;

    // Validate namespace is still active before processing
    await this.validateNamespaceHasMembers(invitation.namespaceId);

    // Check if user already exists
    const existingUser = await this.userService.findByEmail(email);

    if (existingUser) {
      // User exists - just add to namespace
      await transaction(this.dataSource.manager, async (tx) => {
        await this.handleUserInvitation(existingUser.id, invitation, tx);
      });

      return {
        id: existingUser.id,
        access_token: this.jwtService.sign({
          sub: existingUser.id,
          username: existingUser.username,
        }),
        namespaceId: invitation.namespaceId,
      };
    }

    // User doesn't exist - create account and add to namespace
    return await transaction(this.dataSource.manager, async (tx) => {
      const manager = tx.entityManager;

      // Extract username from email (e.g., foo@example.com -> foo)
      const emailUsername = email.split('@')[0];

      // Generate valid username (handles conflicts)
      const username = await this.socialService.getValidUsername(
        emailUsername,
        manager,
      );

      // Create user with empty password (invited users)
      await setRegistrationInviteCode(tx, inviteCode);
      const user = await this.userService.create(
        {
          email,
          username,
          password: '',
          lang,
        },
        manager,
      );

      // Create user's personal namespace and record it as the registration space.
      const namespace = await this.namespaceService.createUserNamespace(
        user.id,
        user.username,
        tx,
        lang,
      );
      await manager.update(User, user.id, {
        registrationNamespaceId: namespace.id,
      });

      // Add user to the invited namespace
      await this.handleUserInvitation(user.id, invitation, tx);

      return {
        id: user.id,
        access_token: this.jwtService.sign({
          sub: user.id,
          username: user.username,
        }),
        namespaceId: invitation.namespaceId,
      };
    });
  }

  async inviteGroup(
    namespaceId: string,
    resourceId: string,
    groupTitles: string[],
    permission: ResourcePermission,
  ): Promise<void> {
    const groups = await this.groupsService.getGroupsByTitles(
      namespaceId,
      groupTitles,
    );
    const foundTitles = groups.map((g) => g.title);
    const missingTitles = groupTitles.filter((t) => !foundTitles.includes(t));
    if (missingTitles.length > 0) {
      const message = this.i18n.t('invitation.errors.groupsNotFound', {
        args: { titles: missingTitles.join(', ') },
      });
      throw new AppException(
        message,
        'GROUPS_NOT_FOUND',
        HttpStatus.BAD_REQUEST,
      );
    }
    for (const group of groups) {
      await this.permissionsService.updateGroupPermission(
        namespaceId,
        resourceId,
        group.id,
        permission,
      );
    }
  }

  async handleUserInvitation(
    userId: string,
    invitation: UserInvitationDto,
    tx?: Transaction,
  ) {
    if (!tx) {
      return await transaction(this.dataSource.manager, (tx) =>
        this.handleUserInvitation(userId, invitation, tx),
      );
    }

    const manager = tx.entityManager;

    await this.namespaceService.addMember(
      invitation.namespaceId,
      userId,
      invitation.namespaceRole,
      getRootPermission(invitation),
      tx,
    );
    if (invitation.groupId) {
      await this.groupsService.addGroupUser(
        invitation.namespaceId,
        invitation.groupId,
        userId,
        manager,
      );
    }
    if (invitation.resourceId && invitation.permission) {
      await this.permissionsService.updateUserPermission(
        invitation.namespaceId,
        invitation.resourceId,
        userId,
        invitation.permission,
        manager,
      );
    }
  }

  async validateNamespaceHasMembers(namespaceId: string): Promise<void> {
    try {
      // getNamespace will throw WORKSPACE_NOT_FOUND if namespace is soft-deleted
      await this.namespaceService.getNamespace(namespaceId);
    } catch (error) {
      // Show invitationNotFound if namespace doesn't exist
      if (
        error instanceof AppException &&
        error.code === 'WORKSPACE_NOT_FOUND'
      ) {
        const message = this.i18n.t('invitation.errors.invitationNotFound');
        throw new AppException(
          message,
          'INVITATION_NOT_FOUND',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
      throw error;
    }

    // Ensure namespace has at least one active member
    const memberCount = await this.namespaceService.countMembers(namespaceId);
    if (memberCount === 0) {
      const message = this.i18n.t('invitation.errors.invitationNotFound');
      throw new AppException(
        message,
        'INVITATION_NOT_FOUND',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
  }

  jwtVerify(token: string) {
    if (!token) {
      const message = this.i18n.t('auth.errors.noToken');
      throw new AppException(message, 'NO_TOKEN', HttpStatus.UNAUTHORIZED);
    }
    try {
      return this.jwtService.verify(token);
    } catch (error) {
      if (!this.knownErrors.some((cls) => error instanceof cls)) {
        this.logger.error({ error });
      }
      const message = this.i18n.t('auth.errors.invalidToken');
      throw new AppException(message, 'INVALID_TOKEN', HttpStatus.UNAUTHORIZED);
    }
  }
}

function getRootPermission(invitation: UserInvitationDto): ResourcePermission {
  if (invitation.groupId || invitation.resourceId) {
    return ResourcePermission.NO_ACCESS;
  }
  return invitation.permission || ResourcePermission.FULL_ACCESS;
}
