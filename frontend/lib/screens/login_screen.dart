import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:package_info_plus/package_info_plus.dart';
import 'package:provider/provider.dart';
import '../theme.dart';
import '../providers/auth_provider.dart';
import '../services/apple_auth_service.dart';
import '../services/compte_afrisoft_service.dart';
import '../services/otp_sms_autofill.dart';
import '../utils/phone.dart';
import '../widgets/app_logo.dart';

enum _LoginStep { phone, otp, pinUnlock, pinCreate }

class LoginScreen extends StatefulWidget {
  final VoidCallback onSuccess;
  final VoidCallback? onBack;
  final VoidCallback? onTerms;
  final VoidCallback? onPrivacy;
  const LoginScreen({
    super.key,
    required this.onSuccess,
    this.onBack,
    this.onTerms,
    this.onPrivacy,
  });

  @override
  State<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends State<LoginScreen> {
  final _phoneCtrl = TextEditingController();
  final _codeCtrl = TextEditingController();
  final _pseudoCtrl = TextEditingController();
  final _pinCtrl = TextEditingController();
  final _pinConfirmCtrl = TextEditingController();
  _LoginStep _step = _LoginStep.phone;
  bool _isNew = false;
  bool _accepteCgu = false;
  bool _bootstrapped = false;
  AuthProvider? _auth;
  String _appVersionLabel = '';

  /// Compte AfriSoft on: every button leads there. Off or down: former sign-in.
  AfrisoftConfig? _afrisoft;
  late Future<void> _afrisoftRead;

  /// The person agreed to link, and is proving the account is theirs the former way.
  bool _linkAfterLogin = false;

  @override
  void initState() {
    super.initState();
    _afrisoftRead = _readAfrisoft();
    WidgetsBinding.instance.addPostFrameCallback((_) => _bootstrap());
    _loadAppVersion();
  }

  Future<void> _loadAppVersion() async {
    try {
      final info = await PackageInfo.fromPlatform();
      if (!mounted) return;
      setState(() => _appVersionLabel = '${info.version}+${info.buildNumber}');
    } catch (_) {
      /* ignore — version label is diagnostic only */
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final auth = context.read<AuthProvider>();
    if (!identical(_auth, auth)) {
      _auth?.removeListener(_onAuthTick);
      _auth = auth;
      _auth!.addListener(_onAuthTick);
    }
  }

  void _onAuthTick() {
    if (!mounted || _auth == null) return;
    _syncStepFromAuth(_auth!);
  }

  void _syncStepFromAuth(AuthProvider auth) {
    if (auth.needsPinSetup && auth.isAuthenticated) {
      if (_step != _LoginStep.pinCreate) {
        setState(() => _step = _LoginStep.pinCreate);
      }
    } else if (auth.hasLocalPin && !auth.pinUnlocked && _step == _LoginStep.phone) {
      setState(() => _step = _LoginStep.pinUnlock);
    }
  }

  Future<void> _bootstrap() async {
    final auth = context.read<AuthProvider>();
    await auth.loadPinState();
    if (!mounted) return;
    setState(() {
      if (auth.needsPinSetup && auth.isAuthenticated) {
        _step = _LoginStep.pinCreate;
      } else if (auth.hasLocalPin) {
        _step = _LoginStep.pinUnlock;
      }
      _bootstrapped = true;
    });
  }

  @override
  void dispose() {
    stopOtpSmsListen();
    _auth?.removeListener(_onAuthTick);
    _phoneCtrl.dispose();
    _codeCtrl.dispose();
    _pseudoCtrl.dispose();
    _pinCtrl.dispose();
    _pinConfirmCtrl.dispose();
    super.dispose();
  }

  InputDecoration _fieldDecoration({required String hint, required IconData icon}) {
    return InputDecoration(
      hintText: hint,
      hintStyle: const TextStyle(color: Colors.white38),
      filled: true,
      fillColor: Colors.white.withValues(alpha: 0.1),
      border: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: BorderSide.none),
      prefixIcon: Icon(icon, color: Colors.white54),
    );
  }

  /// Only real phone numbers — never last-4 of a UUID (Google-only PIN identity).
  String _pinAccountHint(AuthProvider auth) {
    for (final raw in <String?>[
      auth.phone,
      auth.user?['phone'] as String?,
      auth.pinPhone,
    ]) {
      final digits = (raw ?? '').replaceAll(RegExp(r'\D'), '');
      if (digits.length >= 8) {
        return 'Numéro •••• ${digits.substring(digits.length - 4)}';
      }
    }
    final email = auth.user?['email']?.toString();
    if (email != null && email.contains('@')) {
      final at = email.indexOf('@');
      final local = email.substring(0, at);
      final domain = email.substring(at + 1);
      final maskedLocal = local.length <= 2
          ? '••'
          : '${local[0]}••${local[local.length - 1]}';
      return 'Compte $maskedLocal@$domain';
    }
    return 'Compte connecté';
  }

  void _applyExposedCode(AuthProvider auth) {
    final code = auth.devCode;
    if (code != null && code.isNotEmpty) {
      _codeCtrl.text = code;
    }
  }

  Future<void> _enterOtpStep() async {
    stopOtpSmsListen();
    setState(() => _step = _LoginStep.otp);
    // Start User Consent before SMS arrives when possible.
    startOtpSmsListen(
      onCode: (code) {
        if (!mounted) return;
        setState(() => _codeCtrl.text = code);
      },
    );
  }

  Future<void> _readAfrisoft() async {
    final config = await context.read<AuthProvider>().afrisoftConfig();
    if (mounted) setState(() => _afrisoft = config);
  }

  /// False when the Compte AfriSoft is not used: the caller then signs in the former way.
  Future<bool> _viaAfrisoft({String? method, String? phone}) async {
    await _afrisoftRead;
    final config = _afrisoft;
    if (!mounted || config == null || !config.methods.contains(method ?? 'phone')) return false;
    final auth = context.read<AuthProvider>();
    var outcome = await auth.loginWithAfrisoft(config, method: method, phone: phone);
    if (!mounted) return true;
    if (outcome == AfrisoftOutcome.askConsent) {
      final agreed = await _askLink(
        'Vous avez déjà un compte SafeAlert. Voulez-vous le relier à votre Compte AfriSoft ? '
        'Vos contacts et vos groupes restent.',
        'Relier',
      );
      if (!agreed || !mounted) return true;
      outcome = await auth.linkAfrisoft();
    } else if (outcome == AfrisoftOutcome.askProof) {
      final agreed = await _askLink(
        "Votre compte SafeAlert n'a pas servi depuis longtemps. Pour vérifier qu'il est bien à vous, "
        "connectez-vous une fois comme avant. Il sera ensuite relié à votre Compte AfriSoft.",
        'Continuer',
      );
      if (!agreed || !mounted) return true;
      setState(() {
        _linkAfterLogin = true;
        _afrisoft = null;
      });
      return true;
    }
    if (!mounted) return true;
    if (outcome == AfrisoftOutcome.signedIn) {
      _goToPinCreate();
    } else if (outcome == AfrisoftOutcome.failed) {
      // Never leave someone stuck: the former sign-in comes back.
      setState(() => _afrisoft = null);
    }
    return true;
  }

  Future<bool> _askLink(String text, String action) async =>
      await showDialog<bool>(
        context: context,
        barrierDismissible: false,
        builder: (context) => AlertDialog(
          scrollable: true,
          title: const Text('Votre compte SafeAlert'),
          content: Text(text),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('Annuler')),
            FilledButton(onPressed: () => Navigator.pop(context, true), child: Text(action)),
          ],
        ),
      ) ??
      false;

  /// After a former sign-in. If linking fails, the person is signed in anyway.
  Future<void> _finishLogin() async {
    if (_linkAfterLogin) {
      _linkAfterLogin = false;
      final auth = context.read<AuthProvider>();
      if (await auth.linkAfrisoft() != AfrisoftOutcome.signedIn) auth.clearError();
    }
    if (mounted) _goToPinCreate();
  }

  void _goToPinCreate() {
    _pinCtrl.clear();
    _pinConfirmCtrl.clear();
    setState(() => _step = _LoginStep.pinCreate);
  }

  Future<void> _continueWithGoogle() async {
    if (!_accepteCgu) {
      _showCguRequired();
      return;
    }
    if (await _viaAfrisoft(method: 'google') || !mounted) return;
    final auth = context.read<AuthProvider>();
    final ok = await auth.loginWithGoogle();
    if (ok && mounted) await _finishLogin();
  }

  Future<void> _continueWithApple() async {
    if (!_accepteCgu) {
      _showCguRequired();
      return;
    }
    if (await _viaAfrisoft(method: 'apple') || !mounted) return;
    final auth = context.read<AuthProvider>();
    final ok = await auth.loginWithApple();
    if (ok && mounted) await _finishLogin();
  }

  void _showCguRequired() {
    context.read<AuthProvider>().setLoginGateError(
      'Veuillez accepter les CGU et la Politique de confidentialité pour continuer',
    );
  }

  Future<void> _sendCode() async {
    if (!_accepteCgu) {
      _showCguRequired();
      return;
    }
    // An invalid number is reported by requestCode below.
    final phone = normalizePhone(_phoneCtrl.text.trim());
    if (phone != null && await _viaAfrisoft(phone: phone)) return;
    if (!mounted) return;
    final auth = context.read<AuthProvider>();
    final ok = await auth.requestCode(_phoneCtrl.text.trim());
    if (ok && mounted) {
      _applyExposedCode(auth);
      await _enterOtpStep();
    }
  }

  Future<void> _verify() async {
    final auth = context.read<AuthProvider>();
    final ok = await auth.verifyCode(
      _codeCtrl.text.trim(),
      pseudo: _isNew ? _pseudoCtrl.text.trim() : null,
      isNewAccount: _isNew,
    );
    if (ok && mounted) {
      stopOtpSmsListen();
      await _finishLogin();
    }
  }

  Future<void> _unlockPin() async {
    final auth = context.read<AuthProvider>();
    final ok = await auth.unlockWithPin(_pinCtrl.text.trim());
    if (ok && mounted) {
      widget.onSuccess();
      return;
    }
    if (mounted &&
        auth.error != null &&
        auth.error!.contains('Session expirée')) {
      final sent = await auth.requestForgotPinCode();
      if (sent && mounted) {
        _applyExposedCode(auth);
        await _enterOtpStep();
      }
    }
  }

  Future<void> _switchPhone() async {
    final auth = context.read<AuthProvider>();
    await auth.switchPhone();
    stopOtpSmsListen();
    _phoneCtrl.clear();
    _codeCtrl.clear();
    _pinCtrl.clear();
    _pinConfirmCtrl.clear();
    if (mounted) setState(() => _step = _LoginStep.phone);
  }

  Future<void> _savePin() async {
    final auth = context.read<AuthProvider>();
    final ok = await auth.setLocalPin(
      _pinCtrl.text.trim(),
      confirm: _pinConfirmCtrl.text.trim(),
    );
    if (ok && mounted) widget.onSuccess();
  }

  Future<void> _forgotPin() async {
    final auth = context.read<AuthProvider>();
    final ok = await auth.requestForgotPinCode();
    if (ok && mounted) {
      _applyExposedCode(auth);
      await _enterOtpStep();
      return;
    }
    if (mounted && auth.pinPhone == null && auth.phone == null) {
      setState(() => _step = _LoginStep.phone);
    }
  }

  _LoginStep _effectiveStep(AuthProvider auth) {
    if (_step == _LoginStep.otp) return _LoginStep.otp;
    if (auth.needsPinSetup && auth.isAuthenticated) return _LoginStep.pinCreate;
    if (auth.hasLocalPin && !auth.pinUnlocked) return _LoginStep.pinUnlock;
    return _step;
  }

  bool get _showApple =>
      !kIsWeb && defaultTargetPlatform == TargetPlatform.iOS && AppleAuthService.isAvailable;

  @override
  Widget build(BuildContext context) {
    final auth = context.watch<AuthProvider>();
    final step = _effectiveStep(auth);
    final viewInsets = MediaQuery.viewInsetsOf(context);

    return Scaffold(
      backgroundColor: AppColors.bleuFonce,
      resizeToAvoidBottomInset: true,
      body: SafeArea(
        child: Column(
          children: [
            if (widget.onBack != null)
              Align(
                alignment: Alignment.centerLeft,
                child: IconButton(
                  onPressed: widget.onBack,
                  icon: const Icon(Icons.arrow_back, color: Colors.white70),
                ),
              ),
            Expanded(
              child: LayoutBuilder(
                builder: (context, constraints) {
                  final hPad = constraints.maxWidth < 360 ? 20.0 : 32.0;
                  return SingleChildScrollView(
                    padding: EdgeInsets.fromLTRB(hPad, 24, hPad, 24 + viewInsets.bottom),
                    keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
                    child: ConstrainedBox(
                      constraints: BoxConstraints(
                        minHeight: (constraints.maxHeight - viewInsets.bottom).clamp(0.0, double.infinity),
                      ),
                      child: Column(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          const AppLogo(size: 96),
                          const SizedBox(height: 20),
                          const Text(
                            'SafeAlert',
                            style: TextStyle(color: Colors.white, fontSize: 28, fontWeight: FontWeight.w800),
                          ),
                          const SizedBox(height: 8),
                          Text(
                            _subtitleFor(step),
                            textAlign: TextAlign.center,
                            style: const TextStyle(color: Colors.white60, fontSize: 13),
                          ),
                          const SizedBox(height: 32),
                          AnimatedSwitcher(
                            duration: const Duration(milliseconds: 240),
                            switchInCurve: Curves.easeOutCubic,
                            switchOutCurve: Curves.easeInCubic,
                            child: !_bootstrapped
                                ? const SizedBox(
                                    key: ValueKey('boot'),
                                    height: 28,
                                    width: 28,
                                    child: CircularProgressIndicator(
                                      strokeWidth: 2,
                                      color: Colors.white70,
                                    ),
                                  )
                                : KeyedSubtree(
                                    key: ValueKey(step),
                                    child: Column(
                                      mainAxisSize: MainAxisSize.min,
                                      children: step == _LoginStep.phone
                                          ? _phoneFields(auth)
                                          : step == _LoginStep.otp
                                              ? _otpFields(auth)
                                              : step == _LoginStep.pinUnlock
                                                  ? _pinUnlockFields(auth)
                                                  : _pinCreateFields(auth),
                                    ),
                                  ),
                          ),
                          if (auth.error != null) ...[
                            const SizedBox(height: 12),
                            Text(
                              _appVersionLabel.isEmpty
                                  ? auth.error!
                                  : '${auth.error!}\n(app $_appVersionLabel)',
                              textAlign: TextAlign.center,
                              maxLines: 8,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(color: AppColors.rouge, fontSize: 12),
                            ),
                          ],
                          // CGU / confidentialité : liens dans la case à cocher uniquement.
                          // Manuel : accessible après connexion (Aide).
                          if (_appVersionLabel.isNotEmpty) ...[
                            const SizedBox(height: 16),
                            Text(
                              _appVersionLabel,
                              style: const TextStyle(color: Colors.white38, fontSize: 11),
                            ),
                          ],
                        ],
                      ),
                    ),
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }

  String _subtitleFor(_LoginStep step) {
    switch (step) {
      case _LoginStep.phone:
        return 'Connectez-vous avec Google ou votre numéro';
      case _LoginStep.otp:
        return 'Saisissez le code reçu par SMS';
      case _LoginStep.pinUnlock:
        return 'Entrez votre code PIN pour ouvrir l\'application';
      case _LoginStep.pinCreate:
        return 'Créez un code PIN (4 à 6 chiffres). Plus de SMS à chaque connexion.';
    }
  }

  Widget _cguCheckbox() {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Checkbox(
          value: _accepteCgu,
          onChanged: (v) => setState(() => _accepteCgu = v ?? false),
          fillColor: WidgetStateProperty.resolveWith((_) => Colors.white54),
          materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
          visualDensity: VisualDensity.compact,
        ),
        Expanded(
          child: Padding(
            padding: const EdgeInsets.only(top: 10),
            child: Wrap(
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                const Text("J'accepte les ", style: TextStyle(color: Colors.white70, fontSize: 12)),
                GestureDetector(
                  onTap: widget.onTerms,
                  child: Text(
                    'CGU',
                    style: TextStyle(
                      color: widget.onTerms != null ? AppColors.vert : Colors.white70,
                      fontSize: 12,
                      fontWeight: FontWeight.w700,
                      decoration: TextDecoration.underline,
                    ),
                  ),
                ),
                const Text(' et la ', style: TextStyle(color: Colors.white70, fontSize: 12)),
                GestureDetector(
                  onTap: widget.onPrivacy,
                  child: Text(
                    'Politique de confidentialité',
                    style: TextStyle(
                      color: widget.onPrivacy != null ? AppColors.vert : Colors.white70,
                      fontSize: 12,
                      fontWeight: FontWeight.w700,
                      decoration: TextDecoration.underline,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }

  List<Widget> _phoneFields(AuthProvider auth) {
    final showApple = _showApple || (_afrisoft?.methods.contains('apple') ?? false);
    return [
      _cguCheckbox(),
      const SizedBox(height: 16),
      SizedBox(
        width: double.infinity,
        child: OutlinedButton.icon(
          onPressed: auth.loading || !_accepteCgu ? null : _continueWithGoogle,
          icon: const Icon(Icons.g_mobiledata, color: Colors.white, size: 28),
          label: auth.loading
              ? const SizedBox(
                  height: 20,
                  width: 20,
                  child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                )
              : const Text(
                  'Continuer avec Google',
                  style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700, color: Colors.white),
                ),
          style: OutlinedButton.styleFrom(
            foregroundColor: Colors.white,
            side: const BorderSide(color: Colors.white54),
            padding: const EdgeInsets.symmetric(vertical: 14),
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
          ),
        ),
      ),
      if (showApple) ...[
        const SizedBox(height: 12),
        SizedBox(
          width: double.infinity,
          child: OutlinedButton.icon(
            onPressed: auth.loading || !_accepteCgu ? null : _continueWithApple,
            icon: const Icon(Icons.apple, color: Colors.white, size: 22),
            label: const Text(
              'Continuer avec Apple',
              style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700, color: Colors.white),
            ),
            style: OutlinedButton.styleFrom(
              foregroundColor: Colors.white,
              side: const BorderSide(color: Colors.white54),
              padding: const EdgeInsets.symmetric(vertical: 14),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
            ),
          ),
        ),
      ],
      const SizedBox(height: 16),
      const Row(
        children: [
          Expanded(child: Divider(color: Colors.white24)),
          Padding(
            padding: EdgeInsets.symmetric(horizontal: 12),
            child: Text('ou', style: TextStyle(color: Colors.white54, fontSize: 12)),
          ),
          Expanded(child: Divider(color: Colors.white24)),
        ],
      ),
      const SizedBox(height: 16),
      Semantics(
        label: 'Numéro de téléphone',
        textField: true,
        child: TextField(
          controller: _phoneCtrl,
          keyboardType: TextInputType.phone,
          decoration: _fieldDecoration(hint: '+243 XX XXX XXXX', icon: Icons.phone),
          style: const TextStyle(color: Colors.white, fontSize: 16),
        ),
      ),
      const SizedBox(height: 16),
      SizedBox(
        width: double.infinity,
        child: Semantics(
          button: true,
          label: _afrisoft == null ? 'Envoyer le code de connexion' : 'Continuer avec ce numéro',
          child: ElevatedButton(
            onPressed: auth.loading || !_accepteCgu ? null : _sendCode,
            child: auth.loading
                ? const SizedBox(
                    height: 20,
                    width: 20,
                    child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                  )
                : Text(_afrisoft == null ? 'Envoyer le code' : 'Continuer', style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
          ),
        ),
      ),
      if (_afrisoft != null) ...[
        const SizedBox(height: 14),
        const Text(
          'Téléphone, Google ou Apple : le même Compte AfriSoft, dans toutes les applications AfriSoft.',
          textAlign: TextAlign.center,
          style: TextStyle(color: Colors.white60, fontSize: 12, height: 1.35),
        ),
      ],
    ];
  }

  List<Widget> _otpFields(AuthProvider auth) {
    return [
      if (auth.devCode != null) ...[
        Container(
          width: double.infinity,
          padding: const EdgeInsets.all(12),
          decoration: BoxDecoration(
            color: AppColors.orange.withValues(alpha: 0.2),
            borderRadius: BorderRadius.circular(12),
            border: Border.all(color: AppColors.orange.withValues(alpha: 0.5)),
          ),
          child: Text(
            'Code : ${auth.devCode}',
            textAlign: TextAlign.center,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(color: AppColors.orange, fontSize: 13, fontWeight: FontWeight.w600),
          ),
        ),
        const SizedBox(height: 12),
      ],
      AutofillGroup(
        child: TextField(
          controller: _codeCtrl,
          keyboardType: TextInputType.number,
          maxLength: 6,
          autofillHints: const [AutofillHints.oneTimeCode],
          buildCounter: (_, {required currentLength, required isFocused, maxLength}) => null,
          decoration: _fieldDecoration(hint: 'Code à 6 chiffres', icon: Icons.lock),
          style: const TextStyle(color: Colors.white, fontSize: 16),
        ),
      ),
      const SizedBox(height: 12),
      Row(
        children: [
          Checkbox(
            value: _isNew,
            onChanged: (v) => setState(() => _isNew = v ?? false),
            fillColor: WidgetStateProperty.resolveWith((_) => Colors.white54),
            materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
            visualDensity: VisualDensity.compact,
          ),
          Expanded(
            child: GestureDetector(
              onTap: () => setState(() => _isNew = !_isNew),
              child: const Text('Nouveau compte', style: TextStyle(color: Colors.white60, fontSize: 12)),
            ),
          ),
        ],
      ),
      Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: Text(
          _isNew
              ? 'Un pseudo est requis pour créer le compte.'
              : 'Cochez seulement pour créer un compte. Sinon, connexion avec un numéro déjà inscrit.',
          style: const TextStyle(color: Colors.white38, fontSize: 11),
        ),
      ),
      if (_isNew) ...[
        TextField(
          controller: _pseudoCtrl,
          decoration: InputDecoration(
            hintText: 'Choisissez un pseudo',
            hintStyle: const TextStyle(color: Colors.white38),
            filled: true,
            fillColor: Colors.white.withValues(alpha: 0.1),
            border: OutlineInputBorder(borderRadius: BorderRadius.circular(12), borderSide: BorderSide.none),
          ),
          style: const TextStyle(color: Colors.white, fontSize: 16),
        ),
        const SizedBox(height: 12),
      ],
      SizedBox(
        width: double.infinity,
        child: ElevatedButton(
          onPressed: auth.loading ? null : _verify,
          child: auth.loading
              ? const SizedBox(
                  height: 20,
                  width: 20,
                  child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                )
              : const Text('Vérifier', style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
        ),
      ),
    ];
  }

  List<Widget> _pinUnlockFields(AuthProvider auth) {
    final hint = _pinAccountHint(auth);
    return [
      Padding(
        padding: const EdgeInsets.only(bottom: 16),
        child: Text(
          hint,
          style: const TextStyle(color: Colors.white54, fontSize: 13),
        ),
      ),
      TextField(
        controller: _pinCtrl,
        keyboardType: TextInputType.number,
        obscureText: true,
        maxLength: 6,
        buildCounter: (_, {required currentLength, required isFocused, maxLength}) => null,
        decoration: _fieldDecoration(hint: 'Code PIN', icon: Icons.pin),
        style: const TextStyle(color: Colors.white, fontSize: 16, letterSpacing: 4),
        onSubmitted: (_) {
          if (!auth.loading) _unlockPin();
        },
      ),
      const SizedBox(height: 16),
      SizedBox(
        width: double.infinity,
        child: ElevatedButton(
          onPressed: auth.loading ? null : _unlockPin,
          child: auth.loading
              ? const SizedBox(
                  height: 20,
                  width: 20,
                  child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                )
              : const Text('Déverrouiller', style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
        ),
      ),
      const SizedBox(height: 8),
      TextButton(
        onPressed: auth.loading ? null : _forgotPin,
        child: const Text(
          'Code PIN oublié',
          style: TextStyle(color: Colors.white70, fontSize: 14, fontWeight: FontWeight.w600),
        ),
      ),
      TextButton(
        onPressed: auth.loading ? null : _switchPhone,
        child: const Text(
          'Changer de numéro',
          style: TextStyle(color: Colors.white54, fontSize: 13, fontWeight: FontWeight.w500),
        ),
      ),
    ];
  }

  List<Widget> _pinCreateFields(AuthProvider auth) {
    return [
      TextField(
        controller: _pinCtrl,
        keyboardType: TextInputType.number,
        obscureText: true,
        maxLength: 6,
        buildCounter: (_, {required currentLength, required isFocused, maxLength}) => null,
        decoration: _fieldDecoration(hint: 'PIN (6 chiffres recommandés)', icon: Icons.pin),
        style: const TextStyle(color: Colors.white, fontSize: 16, letterSpacing: 4),
      ),
      const SizedBox(height: 12),
      TextField(
        controller: _pinConfirmCtrl,
        keyboardType: TextInputType.number,
        obscureText: true,
        maxLength: 6,
        buildCounter: (_, {required currentLength, required isFocused, maxLength}) => null,
        decoration: _fieldDecoration(hint: 'Confirmez le code PIN', icon: Icons.lock_outline),
        style: const TextStyle(color: Colors.white, fontSize: 16, letterSpacing: 4),
      ),
      const SizedBox(height: 16),
      SizedBox(
        width: double.infinity,
        child: ElevatedButton(
          onPressed: auth.loading ? null : _savePin,
          child: auth.loading
              ? const SizedBox(
                  height: 20,
                  width: 20,
                  child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                )
              : const Text('Enregistrer le PIN', style: TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
        ),
      ),
    ];
  }
}
