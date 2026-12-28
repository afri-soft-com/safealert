import 'dart:convert';
import 'dart:math';

import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_web_auth_2/flutter_web_auth_2.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// Settings given by the server, which alone turns the Compte AfriSoft on or off.
class AfrisoftConfig {
  final Uri authorizeUrl;
  final String clientId;
  final String redirectUri;
  final String scope;

  /// Ways to sign in that are open: phone, google, apple.
  final List<String> methods;

  const AfrisoftConfig({
    required this.authorizeUrl,
    required this.clientId,
    required this.redirectUri,
    required this.scope,
    required this.methods,
  });

  static AfrisoftConfig? parse(Map<String, dynamic> d) {
    final url = Uri.tryParse(d['authorizeUrl']?.toString() ?? '');
    if (d['enabled'] != true || url == null || !url.hasAuthority) return null;
    return AfrisoftConfig(
      authorizeUrl: url,
      clientId: d['clientId'] as String,
      redirectUri: d['redirectUri'] as String,
      scope: d['scope'] as String,
      methods: [for (final m in (d['methods'] as List?) ?? const []) m.toString()],
    );
  }
}

/// One-time code brought back by the sign-in page, with the secret that goes with it.
typedef AfrisoftCode = ({String code, String verifier});

/// Sign-in through the Compte AfriSoft (OpenID Connect, code + PKCE) in the phone's browser.
class CompteAfrisoftService {
  static const _askAgainKey = 'afrisoft_ask_again';
  static const _unavailable = 'Le Compte AfriSoft ne répond pas. Connectez-vous par code SMS.';

  /// After « Changer de numéro », the page asks again who is there: the phone may be shared.
  static Future<void> noteSignOut() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_askAgainKey, true);
  }

  static Future<void> noteSignIn() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.remove(_askAgainKey);
  }

  static String random([int bytes = 32]) {
    final r = Random.secure();
    return base64UrlEncode(List<int>.generate(bytes, (_) => r.nextInt(256))).replaceAll('=', '');
  }

  static Uri signInUri(
    AfrisoftConfig c, {
    required String verifier,
    required String state,
    bool askAgain = false,
    String? method,
    String? phone,
  }) =>
      c.authorizeUrl.replace(queryParameters: {
        'client_id': c.clientId,
        'redirect_uri': c.redirectUri,
        'response_type': 'code',
        'scope': c.scope,
        'state': state,
        'code_challenge_method': 'S256',
        'code_challenge': base64UrlEncode(sha256.convert(ascii.encode(verifier)).bytes).replaceAll('=', ''),
        if (askAgain) 'prompt': 'login',
        // Straight to Google or Apple, without the page of choices.
        if (method != null) 'direct_sign_in': 'social:$method',
        // Number already typed in the app.
        if (phone != null) 'login_hint': phone.replaceAll(RegExp(r'\D'), ''),
      });

  /// Code of the return link, or null if the person cancelled.
  static String? readReturn(String link, String state) {
    final q = Uri.parse(link).queryParameters;
    // A return that does not come from this request is refused.
    if (q['state'] != state) throw Exception('Connexion refusée. Recommencez.');
    if (q['error'] == 'access_denied') return null;
    final code = q['code'];
    if (code == null || code.isEmpty) throw Exception(_unavailable);
    return code;
  }

  /// Opens the sign-in page. Null if the person cancelled.
  static Future<AfrisoftCode?> Function(AfrisoftConfig c, {String? method, String? phone}) authorize = _inBrowser;

  @visibleForTesting
  static void resetAuthorize() => authorize = _inBrowser;

  static Future<AfrisoftCode?> _inBrowser(AfrisoftConfig c, {String? method, String? phone}) async {
    final verifier = random();
    final state = random(16);
    final prefs = await SharedPreferences.getInstance();
    final String link;
    try {
      link = await FlutterWebAuth2.authenticate(
        url: signInUri(
          c,
          verifier: verifier,
          state: state,
          askAgain: prefs.getBool(_askAgainKey) ?? false,
          method: method,
          phone: phone,
        ).toString(),
        callbackUrlScheme: 'safealert',
      );
    } on PlatformException catch (e) {
      if (e.code == 'CANCELED') return null;
      throw Exception(_unavailable);
    }
    final code = readReturn(link, state);
    return code == null ? null : (code: code, verifier: verifier);
  }
}
